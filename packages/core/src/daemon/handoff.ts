/**
 * a task going on elsewhere: the same conversation on another account, model or effort (a switch), or the work
 * handed to another agent in the same worktree, given the whole conversation so far (a hand-off).
 */
import path from "node:path"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import type { Daemon } from "../daemon.ts"
import { ArcoError } from "../protocol.ts"
import { adapterFor, detectAgents } from "../agents/adapters.ts"
import {
  agentHome,
  defaultAccountId,
  PROVIDERS,
  providerForAgent,
  resolveAccount,
  watchRoots,
} from "../accounts/accounts.ts"
import {
  CARRY_PROVIDERS,
  carryConversation,
  codexProviderOf,
  findConversation,
  recordCarried,
} from "../accounts/carry.ts"
import * as G from "../git/git.ts"
import { EFFORT_AGENTS } from "../accounts/profiles.ts"
import { handoffPrompt } from "../coordination/handoff.ts"
import { pickReviewer } from "../coordination/review.ts"
import { AgentWatcher } from "../records/watch.ts"
import { samePath } from "../coordination/projects.ts"
import type { AgentKind, SessionInfo, UsageInfo } from "../types.ts"
import {
  conversationMarkdown,
  readAntigravityConversation,
  readClaudeConversation,
  readCodexConversation,
  readOpencodeConversation,
  type ConversationEntry,
} from "../coordination/conversation.ts"
import { antigravityHome, antigravityTranscript } from "../agents/antigravity.ts"
import type { Runtime } from "./shared.ts"
import { createSession, spawnAgent } from "./processes.ts"
import { busyByAccount, limitedAccountIds, needKey } from "./accounts.ts"
import { scheduleLimitResume } from "./limits.ts"
import { chatOf } from "./chat.ts"
import { repoParts } from "../coordination/workspace.ts"
import { partChanges } from "./parts.ts"

/** where a session's conversation is written for the agent after it: in the worktree, kept out of git. */
export const CONVERSATIONS_DIR = path.join(".arco", "conversations")

/** a session's conversation from its agent's own record; null when arco can't read one for its agent. */
function readConversation(d: Daemon, i: SessionInfo): { entries: ConversationEntry[]; source: string } | null {
  const id = i.agentSessionId
  const known =
    typeof i.meta.transcriptPath === "string" && existsSync(i.meta.transcriptPath) ? i.meta.transcriptPath : null
  const account = (i.accountId ? d.store.getAccount(i.accountId) : null) ?? null
  if (i.agent === "claude" || i.agent === "codex") {
    const home = account ? agentHome(account) : null
    const file = known ?? (home && id ? findConversation(i.agent, home, id) : null)
    if (!file) return null
    const entries = i.agent === "claude" ? readClaudeConversation(file) : readCodexConversation(file)
    return { entries, source: file }
  }
  if (i.agent === "opencode" && id) {
    const root = watchRoots(d.store).find(
      (r) => r.provider === "opencode" && (!i.accountId || r.accountId === i.accountId),
    )
    const db = root ? path.join(root.dir, "opencode.db") : null
    return db && existsSync(db) ? { entries: readOpencodeConversation(db, id), source: db } : null
  }
  if (i.agent === "antigravity") {
    const file = known ?? (id ? antigravityTranscript(antigravityHome(), id) : null)
    return file ? { entries: readAntigravityConversation(file), source: file } : null
  }
  return null
}

/**
 * the session's whole conversation, written into its worktree (.arco/conversations/<id>.md, out of git's sight) for
 * the agent taking the work over. null when its agent keeps no record arco reads, or the record has nothing yet.
 */
export async function exportConversation(
  d: Daemon,
  rt: Runtime,
): Promise<{ file: string; rel: string; entries: number } | null> {
  const i = rt.info
  const read = readConversation(d, i)
  if (!read?.entries.length) return null
  const rel = path.join(CONVERSATIONS_DIR, `${i.id}.md`)
  const file = path.join(i.worktreePath, rel)
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(
    file,
    conversationMarkdown(read.entries, {
      agentLabel: adapterFor(i.agent).label,
      model: typeof i.meta.model === "string" ? i.meta.model : null,
      sessionId: i.id,
      source: read.source,
    }),
  )
  if (i.repoPath) await G.excludeInside(i.worktreePath).catch(() => {})
  return { file, rel: rel.split(path.sep).join("/"), entries: read.entries.length }
}

/**
 * go on with the same conversation on another account of the same provider, or with another model
 * or effort: between turns the agent is stopped and resumed by its conversation id. for another
 * account, the conversation's record is copied into that account's profile first. another provider
 * can't take over a conversation; that is a hand-off.
 */
export async function switchSession(
  d: Daemon,
  p: { id: string; accountId?: string | null; model?: string | null; effort?: string | null; force?: boolean },
): Promise<SessionInfo> {
  const rt = d.rt(p.id)
  const a = rt.info
  const label = adapterFor(a.agent).label
  // a chat goes on wherever its next turn runs, the conversation with it.
  if (a.meta.transport === "chat") {
    const model = p.model === undefined ? undefined : p.model === "default" ? null : p.model
    const effort = p.effort === undefined ? undefined : p.effort === "default" ? null : p.effort
    chatOf(d, rt).retarget({ accountId: p.accountId ?? undefined, model, effort })
    return d.view(rt)
  }
  if (a.kind === "external")
    throw new ArcoError(
      "invalid_state",
      `arco didn't start ${a.id}; adopt it to continue it in arco, then switch it.`,
      `arco adopt ${a.id}`,
    )
  if (a.kind === "login" || a.agent === "shell")
    throw new ArcoError(
      "invalid_state",
      `${a.id} is a ${a.kind === "login" ? "sign-in" : "shell"} session; it has no account or model to switch.`,
    )
  if (a.meta.handedOffTo)
    throw new ArcoError(
      "invalid_state",
      `${a.id} was handed off to ${String(a.meta.handedOffTo)}; switch that one.`,
      `arco switch ${String(a.meta.handedOffTo)}`,
    )
  const provider = providerForAgent(a.agent)!
  const current =
    (a.accountId ? d.store.getAccount(a.accountId) : null) ?? d.store.getAccount(defaultAccountId(provider)) ?? null
  let target = current
  const asked = typeof p.accountId === "string" && p.accountId.trim() ? p.accountId.trim() : null
  if (asked) {
    const named = asked.includes(":") ? asked.split(":")[0]! : null
    if (named && named !== provider) {
      throw new ArcoError(
        "invalid_arguments",
        `${asked} is a ${named} account and ${a.id} runs ${a.agent}. Another agent can't take over a conversation; a hand-off starts it fresh with a summary.`,
        `arco handoff ${a.id} --agent ${named} --account ${asked}`,
      )
    }
    if (asked === "auto") throw new ArcoError("invalid_arguments", "Name the account to switch to.", "arco account ls")
    target = resolveAccount(d.store, a.agent, asked)
    needKey(d, target)
  }
  const pick = (v: string | null | undefined, cur: unknown) =>
    v === undefined
      ? typeof cur === "string"
        ? cur
        : null
      : v === null || v.trim() === "" || v.trim() === "default"
        ? null
        : v.trim()
  const model = pick(p.model, a.meta.model)
  const effort = pick(p.effort, a.meta.effort)
  const accountChanged = Boolean(target && current && target.id !== current.id)
  if (
    !accountChanged &&
    model === ((a.meta.model as string | undefined) ?? null) &&
    effort === ((a.meta.effort as string | undefined) ?? null)
  ) {
    throw new ArcoError(
      "invalid_arguments",
      `${a.id} already runs ${[current?.id, model ?? "its default model", effort ? `effort ${effort}` : null].filter(Boolean).join(", ")}; pass --account, --model or --effort.`,
    )
  }
  if (effort && p.effort !== undefined && !EFFORT_AGENTS.includes(a.agent)) {
    throw new ArcoError(
      "invalid_arguments",
      `arco can't set effort for ${a.agent}${a.agent === "opencode" ? "; put it in the model as provider/model#variant" : ""}.`,
    )
  }
  const again = [
    `arco switch ${a.id}`,
    asked ? ` --account ${target!.id}` : "",
    p.model !== undefined ? ` --model ${model ?? "default"}` : "",
    p.effort !== undefined ? ` --effort ${effort ?? "default"}` : "",
  ].join("")
  if (accountChanged && !CARRY_PROVIDERS.includes(provider)) {
    throw new ArcoError(
      "unsupported",
      `${label} keeps its conversations where arco can't move them, so this one can't change account. A hand-off continues the task on ${target!.id}, told what happened.`,
      `arco handoff ${a.id} --agent ${a.agent} --account ${target!.id}`,
    )
  }
  if (!a.agentSessionId || !adapterFor(a.agent).canResume(a)) {
    throw new ArcoError(
      "not_resumable",
      `arco never learned ${label}'s conversation id for ${a.id}, so it can't continue the conversation.`,
    )
  }
  if (!existsSync(a.worktreePath)) throw new ArcoError("not_found", `Worktree ${a.worktreePath} no longer exists.`)
  const step = a.meta.pipeline as { run: string } | undefined
  if (step) {
    let running = false
    try {
      running = d.pipelines.get(step.run).status === "running"
    } catch {}
    if (running)
      throw new ArcoError(
        "invalid_state",
        `${a.id} is a step of pipeline run ${step.run}; stop the run first.`,
        `arco runs stop ${step.run}`,
      )
  }
  const alive = () => Boolean(rt.pty && !rt.pty.exited)
  if (alive() && a.status === "working" && !p.force) {
    throw new ArcoError(
      "busy",
      `${a.id} is in the middle of a turn; switching now stops that turn where it is.`,
      `${again} --force`,
    )
  }
  // find the record before anything stops, so a conversation that can't move keeps running.
  let fromHome: string | null = null
  let toHome: string | null = null
  if (accountChanged) {
    fromHome = agentHome(current!)
    toHome = agentHome(target!)
    if (!fromHome || !toHome)
      throw new ArcoError("unsupported", `arco doesn't know where ${label} keeps its conversations.`)
    if (samePath(fromHome, toHome))
      throw new ArcoError(
        "invalid_state",
        `${current!.id} and ${target!.id} use the same folder (${fromHome}); there is nothing to switch.`,
      )
    if (!findConversation(provider, fromHome, a.agentSessionId)) {
      throw new ArcoError(
        "not_found",
        `${label}'s record of conversation ${a.agentSessionId} isn't under ${fromHome}, so arco can't carry it to ${target!.id}.`,
      )
    }
  }

  if (alive()) {
    await new Promise<void>((resolve, reject) => {
      const timers: ReturnType<typeof setTimeout>[] = []
      const done = () => {
        for (const t of timers) clearTimeout(t)
        resolve()
      }
      rt.restart = done
      rt.pty!.kill(false)
      timers.push(setTimeout(() => rt.restart === done && rt.pty?.kill(true), 5000))
      timers.push(
        setTimeout(() => {
          if (rt.restart !== done) return
          rt.restart = null
          reject(
            new ArcoError(
              "still_running",
              `${a.id} didn't stop, so arco left it running on ${current?.id ?? "its account"}.`,
              `arco stop ${a.id} --force`,
            ),
          )
        }, 9000),
      )
    })
  }

  const meta: Record<string, unknown> = { ...rt.info.meta, blocker: null, blockerFrom: null, phase: null }
  // on another account, the old one's limit and its reset are no longer this session's to wait for. its screen can
  // still show that limit's message once the conversation resumes: movedAt tells the screen probe so.
  if (accountChanged) Object.assign(meta, { limitReset: null, resumeAtReset: false, lastError: null })
  meta.movedAt = Date.now()
  if (model) meta.model = model
  else delete meta.model
  if (effort) meta.effort = effort
  else delete meta.effort
  // the conversation's totals so far: what the account it leaves took (usage.ts splits them).
  let before: UsageInfo | null = null
  if (accountChanged) {
    // copied after the agent stopped, so the copy has every last line.
    const source = findConversation(provider, fromHome!, a.agentSessionId)!
    before =
      (await AgentWatcher.readRecord({ provider, accountId: current!.id, dir: fromHome! }, source))?.usage ?? null
    const carried = carryConversation({
      provider,
      source,
      fromHome: fromHome!,
      toHome: toHome!,
      codexProvider: provider === "codex" ? codexProviderOf(target!) : null,
    })
    recordCarried(carried, { sessionId: a.id, fromAccount: current!.id, toAccount: target!.id })
    meta.transcriptPath = carried.file
  }
  const switched = {
    at: Date.now(),
    from: current?.id ?? null,
    to: target?.id ?? null,
    model,
    effort,
    ...(accountChanged ? { usage: before } : {}),
  }
  meta.switches = [...((rt.info.meta.switches as unknown[]) ?? []), switched]
  d.store.addEvent(a.id, "switched", switched)
  d.patch(rt, { accountId: target?.id ?? a.accountId, attention: null, meta })
  const what = [
    accountChanged ? target!.id : null,
    p.model !== undefined ? (model ?? "default model") : null,
    p.effort !== undefined ? `effort ${effort ?? "default"}` : null,
  ]
    .filter(Boolean)
    .join(", ")
  if (accountChanged) scheduleLimitResume(d)
  rt.mirror.write(`\r\n\x1b[2m[arco] switched to ${what}; resuming the conversation…\x1b[0m\r\n`)
  spawnAgent(d, rt, true)
  return d.view(rt)
}

/**
 * continue a task with another agent (or account) in the same worktree and branch, e.g. when one
 * hits its usage limit. the old agent is stopped first so two agents never edit the files at once,
 * and the worktree moves to the new session, so removing the old one keeps it.
 */
export async function handoff(
  d: Daemon,
  p: {
    id: string
    /** "auto": another installed provider if there is one, else the same provider on another account. */
    agent: AgentKind | "auto"
    model?: string
    effort?: string
    accountId?: string | null
    transport?: "tui" | "acp"
    approve?: "ask" | "auto"
    message?: string
  },
): Promise<SessionInfo> {
  const from = d.rt(p.id)
  const a = from.info
  // a chat is handed to another agent by running its next turn there: the conversation goes with it.
  if (a.meta.transport === "chat") {
    chatOf(d, from).retarget({
      agent: p.agent === "auto" ? undefined : p.agent,
      accountId: p.accountId ?? undefined,
      model: p.model,
      effort: p.effort,
    })
    return d.view(from)
  }
  let agent = p.agent
  if (agent === "auto") {
    const installed = Object.entries(await detectAgents())
      .filter(([k, v]) => v.installed && k !== "shell")
      .map(([k]) => k as AgentKind)
    agent = pickReviewer(a.agent, installed)
  }
  if (!agent || !(PROVIDERS as string[]).includes(agent)) {
    throw new ArcoError("invalid_arguments", "Hand off to an agent with --agent claude|codex|opencode|auto.")
  }
  // staying with the same provider only helps on another login: limits are per account.
  const account = resolveAccount(d.store, agent, p.accountId ?? "auto", busyByAccount(d), [
    ...(agent === a.agent && a.accountId ? [a.accountId] : []),
    ...limitedAccountIds(d),
  ])
  needKey(d, account)
  if (a.kind !== "task")
    throw new ArcoError("invalid_state", `Only task sessions can be handed off; ${a.id} is a ${a.kind} session.`)
  if (a.meta.handedOffTo)
    throw new ArcoError(
      "invalid_state",
      `${a.id} was already handed off to ${String(a.meta.handedOffTo)}.`,
      `arco handoff ${String(a.meta.handedOffTo)}`,
    )
  const step = a.meta.pipeline as { run: string } | undefined
  if (step) {
    let running = false
    try {
      running = d.pipelines.get(step.run).status === "running"
    } catch {}
    if (running)
      throw new ArcoError(
        "invalid_state",
        `${a.id} is a step of pipeline run ${step.run}; stop the run first.`,
        `arco runs stop ${step.run}`,
      )
  }
  if (!existsSync(a.worktreePath)) throw new ArcoError("not_found", `Worktree ${a.worktreePath} no longer exists.`)

  // what the next agent needs to know, read before the old session stops.
  await from.mirror.snapshot(0)
  const screen = from.mirror.screenText()
  let base: string | null = null
  let changes: string[] = []
  if (repoParts(a).length) {
    const parts = await partChanges(a)
    base = parts.find((x) => x.base)?.base ?? null
    changes = parts.flatMap((x) => x.files.map((f) => `${f.status} ${f.path}`))
  }
  // a chain of hand-offs keeps the original task, not the previous hand-off prompt.
  const task = String(a.meta.task ?? a.prompt ?? a.title)
  const reason = a.meta.blocker === "usage limit" ? "it hit its usage limit" : null

  from.stopRequested = true
  from.pendingLaunch = null
  // the runtime drops its pty when the process exits.
  const alive = () => Boolean(from.pty && !from.pty.exited)
  if (alive()) {
    from.pty!.kill(false)
    for (let i = 0; i < 50 && alive(); i++) await Bun.sleep(100)
    if (alive()) from.pty!.kill(true)
    for (let i = 0; i < 30 && alive(); i++) await Bun.sleep(100)
    if (alive())
      throw new ArcoError(
        "still_running",
        `${a.id} didn't stop, so arco won't start a second agent in its worktree.`,
        `arco stop ${a.id} --force`,
      )
  } else if (a.status !== "stopped" && a.status !== "exited" && a.status !== "failed") {
    d.patch(from, { status: "stopped" })
  }

  // the whole conversation, from its record now that the agent has stopped writing it.
  const conversation = await exportConversation(d, from).catch(() => null)
  const earlier = Array.isArray(a.meta.conversationFiles)
    ? (a.meta.conversationFiles as unknown[]).filter((f): f is string => typeof f === "string")
    : []

  // a task across several repositories goes on across the same ones.
  const across = a.meta.workspace ? { meta: { workspace: a.meta.workspace } } : {}
  const next = await createSession(
    d,
    {
      agent,
      model: p.model,
      effort: p.effort,
      accountId: account?.id ?? null,
      cwd: a.worktreePath,
      worktree: false,
      baseRef: a.baseRef ?? undefined,
      parentId: a.id,
      title: a.title,
      transport: p.transport,
      approve: p.approve,
      prompt: handoffPrompt({
        fromLabel: adapterFor(a.agent).label,
        task,
        reason,
        base,
        changes,
        screen,
        note: p.message ?? null,
        conversation,
        earlier,
      }),
    },
    across,
  )
  const to = d.rt(next.id)
  const owned = Boolean(a.meta.ownsWorktree)
  // the old one is done with: nothing resumes it when its limit resets.
  d.setMeta(from, { ownsWorktree: false, handedOffTo: next.id, resumeAtReset: false })
  scheduleLimitResume(d)
  d.setMeta(to, {
    ownsWorktree: owned,
    handoffFrom: a.id,
    task,
    conversationFiles: conversation ? [...earlier, conversation.rel] : earlier,
    // what the session does by itself (notify, auto-continue…) goes on with the work.
    ...(a.meta.prefs ? { prefs: a.meta.prefs } : {}),
  })
  d.store.addEvent(a.id, "handed_off", {
    to: next.id,
    agent,
    accountId: next.accountId,
    reason,
    conversation: conversation ? { file: conversation.rel, entries: conversation.entries } : null,
  })
  d.store.addEvent(next.id, "handoff_from", { from: a.id, agent: a.agent })
  return d.view(to)
}

/** how long a move waits for the turn that asked for it to end, before it goes ahead anyway. */
export const MOVE_WAIT_MS = 120_000

export interface MovePlan {
  /** what will happen, for the agent that asked to say. */
  text: string
  /** another agent takes over (a hand-off, in a new session); otherwise the conversation goes on in this one. */
  handoff: boolean
}

/**
 * a session's own agent asks, because the user asked it in its chat ("switch to codex", "use opus"), to move its
 * conversation: to another account, model or effort of the same agent the conversation goes on there (a switch,
 * or a hand-off where the agent can't carry it to that account); to another agent, a hand-off, and this session
 * closes. it happens once the turn that asked has ended (or after MOVE_WAIT_MS), so the agent's reply is said and
 * its record is whole.
 */
export function moveSession(
  d: Daemon,
  p: {
    id: string
    agent?: AgentKind | "auto" | null
    accountId?: string | null
    model?: string | null
    effort?: string | null
    message?: string | null
  },
): MovePlan {
  const rt = d.rt(p.id)
  const a = rt.info
  const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null)
  const agent = text(p.agent) as AgentKind | "auto" | null
  const accountId = text(p.accountId)
  const model = text(p.model)
  const effort = text(p.effort)
  if (a.kind !== "task")
    throw new ArcoError("invalid_state", `Only a task's conversation moves; ${a.id} is a ${a.kind} session.`)
  if (a.meta.handedOffTo)
    throw new ArcoError("invalid_state", `${a.id} was already handed off to ${String(a.meta.handedOffTo)}.`)
  if (agent && agent !== "auto" && !(PROVIDERS as string[]).includes(agent))
    throw new ArcoError("invalid_arguments", `arco doesn't know the agent ${agent}; one of ${PROVIDERS.join(", ")}.`)
  const other = Boolean(agent && agent !== a.agent)
  if (!other && !accountId && !model && !effort)
    throw new ArcoError("missing_argument", "Say what to move to: another agent, account, model or effort.")
  if (a.meta.moving) return { text: "arco is already moving this conversation.", handoff: Boolean(a.meta.moving) }
  // a chat moves itself: its next turn runs there, and the conversation goes with it (daemon/chat.ts).
  if (a.meta.transport === "chat") {
    if (agent === "auto") throw new ArcoError("invalid_arguments", "Name the agent to go on with.")
    const t = chatOf(d, rt).retarget({ agent: agent ?? undefined, accountId: accountId ?? undefined, model, effort })
    d.store.addEvent(a.id, "move_asked", { agent, accountId, model, effort })
    return {
      text: `Your next turn runs on ${adapterFor(t.agent).label}${t.model ? ` (${t.model})` : ""}${t.accountId ? ` with ${t.accountId}` : ""}, and the conversation goes with it. Tell the user in one short line.`,
      handoff: false,
    }
  }
  const to = other ? adapterFor(agent === "auto" ? a.agent : agent!).label : adapterFor(a.agent).label
  const what = [
    other ? (agent === "auto" ? "another agent" : to) : null,
    accountId ? `account ${accountId}` : null,
    model ? `model ${model}` : null,
    effort ? `effort ${effort}` : null,
  ]
    .filter(Boolean)
    .join(", ")
  d.setMeta(rt, { moving: { at: Date.now(), agent, accountId, model, effort } })
  d.store.addEvent(a.id, "move_asked", { agent, accountId, model, effort })

  const go = async () => {
    try {
      const note = text(p.message)
      if (other) {
        await handoff(d, {
          id: a.id,
          agent: agent!,
          accountId,
          model: model ?? undefined,
          effort: effort ?? undefined,
          message: note ? `The user asked to move here: ${note}` : "The user asked to move the conversation here.",
        })
      } else {
        try {
          await switchSession(d, { id: a.id, accountId, model, effort, force: true })
        } catch (e) {
          // this agent keeps its conversations where arco can't carry them to that account: a hand-off to it there.
          const reason = (e as ArcoError).reason
          if (reason !== "unsupported" && reason !== "not_resumable") throw e
          await handoff(d, {
            id: a.id,
            agent: a.agent,
            accountId,
            model: model ?? undefined,
            effort: effort ?? undefined,
            message: note ?? undefined,
          })
        }
      }
    } catch (e) {
      const err = e as ArcoError
      d.store.addEvent(a.id, "move_failed", { reason: err.reason ?? null, message: err.message })
      rt.mirror.write(`\r\n\x1b[33m[arco] couldn't move this conversation: ${err.message}\x1b[0m\r\n`)
    } finally {
      d.setMeta(rt, { moving: null })
    }
  }
  // the turn that asked ends first: its reply is said, and the conversation's record has all of it.
  const started = Date.now()
  const wait = () => {
    if (d.stopping) return
    const done = rt.info.status !== "working" && rt.info.status !== "starting"
    if ((done && Date.now() - started > 1500) || Date.now() - started > MOVE_WAIT_MS) return void go()
    setTimeout(wait, 500)
  }
  setTimeout(wait, 500)
  return {
    text: other
      ? `arco hands this conversation to ${what} as soon as this turn ends: it goes on in a new session in this worktree with the whole conversation, and this one closes. Tell the user in one short line, then end your turn.`
      : `arco moves this conversation to ${what} as soon as this turn ends, and it goes on from where it is. Tell the user in one short line, then end your turn.`,
    handoff: other,
  }
}
