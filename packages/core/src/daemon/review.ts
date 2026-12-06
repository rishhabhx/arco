/** review and coordination: switching accounts, handing off, reviews, and typing into an agent. */
import { existsSync } from "node:fs"
import type { Daemon } from "../daemon.ts"
import { type Runtime, log, shortId } from "./shared.ts"
import { ArcoError } from "../protocol.ts"
import { adapterFor, detectAgents } from "../agents/adapters.ts"
import { agentHome, defaultAccountId, PROVIDERS, providerForAgent, resolveAccount } from "../accounts/accounts.ts"
import {
  CARRY_PROVIDERS,
  carryConversation,
  codexProviderOf,
  findConversation,
  recordCarried,
} from "../accounts/carry.ts"
import * as G from "../git/git.ts"
import { loadRepoConfig, loadUserConfig } from "../platform/config.ts"
import { EFFORT_AGENTS, loadSettings } from "../accounts/profiles.ts"
import { handoffPrompt } from "../coordination/handoff.ts"
import { feedbackPrompt, pickReviewer, readReview, reviewPrompt } from "../coordination/review.ts"
import { AgentWatcher } from "../records/watch.ts"
import { samePath } from "../coordination/projects.ts"
import type { AgentKind, SessionInfo, UsageInfo } from "../types.ts"
import { createSession, probeScreen, spawnAgent } from "./processes.ts"
import { busyByAccount, limitedAccountIds, needKey } from "./accounts.ts"
import { launch } from "./queue.ts"
import { cancelRetry } from "./hooks.ts"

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
    accountId?: string | null
    transport?: "tui" | "acp"
    approve?: "ask" | "auto"
    message?: string
  },
): Promise<SessionInfo> {
  const from = d.rt(p.id)
  const a = from.info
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
  if (a.repoPath) {
    const snap = await G.snapshot(a.worktreePath, `refs/arco/snapshots/${a.id}`)
    base = (a.baseRef && (await G.mergeBase(a.worktreePath, a.baseRef, snap.commit))) ?? snap.head
    if (base) changes = (await G.changedFiles(a.worktreePath, base, snap.commit)).map((f) => `${f.status} ${f.path}`)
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

  const next = await createSession(d, {
    agent,
    model: p.model,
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
    }),
  })
  const to = d.rt(next.id)
  const owned = Boolean(a.meta.ownsWorktree)
  d.setMeta(from, { ownsWorktree: false, handedOffTo: next.id })
  d.setMeta(to, { ownsWorktree: owned, handoffFrom: a.id, task })
  d.store.addEvent(a.id, "handed_off", { to: next.id, agent, accountId: next.accountId, reason })
  d.store.addEvent(next.id, "handoff_from", { from: a.id, agent: a.agent })
  return d.view(to)
}

export async function startReview(
  d: Daemon,
  p: { id: string; agent?: AgentKind | "auto"; accountId?: string | null; autoApply?: boolean; model?: string },
) {
  const author = d.rt(p.id)
  const a = author.info
  if (!a.repoPath) throw new ArcoError("not_a_repo", "Only sessions inside a git repository can be reviewed.")
  const snap = await G.snapshot(a.worktreePath, `refs/arco/snapshots/${a.id}`)
  const base = (a.baseRef && (await G.mergeBase(a.worktreePath, a.baseRef, snap.commit))) ?? snap.head ?? snap.commit
  const installed = Object.entries(await detectAgents())
    .filter(([k, v]) => v.installed && k !== "shell")
    .map(([k]) => k as AgentKind)
  const cfg = loadRepoConfig(a.repoPath)
  // an explicit reviewer, then the repo's arco.toml, then the user's review profile, then auto.
  const prof = loadSettings().profiles.review
  const profAgent = prof.agent && prof.agent !== "auto" ? prof.agent : null
  const requested = p.agent && p.agent !== "auto" ? p.agent : cfg.review.agent !== "auto" ? cfg.review.agent : profAgent
  const agent = requested ?? pickReviewer(a.agent, installed)
  // the profile's model and effort were chosen for its agent.
  const model = p.model ?? (profAgent === agent ? prof.model : null)
  const effort = profAgent === agent ? prof.effort : null
  const account = resolveAccount(
    d.store,
    agent,
    p.accountId ?? (profAgent === agent && prof.account ? prof.account : "auto"),
    busyByAccount(d),
    a.accountId ? [a.accountId] : [],
  )
  needKey(d, account)
  const round = ((a.meta.reviewRounds as number) ?? 0) + 1

  const id = shortId()
  const location = cfg.worktree.location ?? loadUserConfig().worktree.location
  const wt = await G.createWorktree({
    repoRoot: a.repoPath,
    slug: `review-${a.id}-${round}`,
    sessionId: id,
    detachAt: snap.commit,
    location,
  })
  const prompt = reviewPrompt({ author: a, mergeBase: base, snapshot: snap.commit, guidelines: cfg.review.guidelines })
  const now = Date.now()
  const info: SessionInfo = {
    id,
    title: `review: ${a.title}`.slice(0, 80),
    kind: "review",
    agent,
    accountId: account?.id ?? null,
    repoPath: a.repoPath,
    worktreePath: wt.path,
    branch: null,
    baseRef: base,
    status: "starting",
    attention: null,
    done: false,
    agentSessionId: null,
    pid: null,
    exitCode: null,
    prompt,
    parentId: a.id,
    createdAt: now,
    updatedAt: now,
    lastActivityAt: null,
    attached: 0,
    cols: a.cols,
    rows: a.rows,
    meta: {
      statusSource: adapterFor(agent).statusSource,
      ownsWorktree: true,
      reviewOf: a.id,
      snapshot: snap.commit,
      round,
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
    },
  }
  d.store.insertSession(info)
  d.store.addEvent(a.id, "review_requested", { reviewer: id, agent, round })
  const rt = d.newRuntime(info)
  d.runtimes.set(id, rt)
  d.setMeta(author, {
    reviewRounds: round,
    latestReview: id,
    autoApply: p.autoApply ?? author.info.meta.autoApply ?? false,
  })
  launch(d, rt, { resume: false, setup: null })
  return d.view(rt)
}

export function checkReview(d: Daemon, rt: Runtime) {
  if (rt.info.meta.reviewReady) return
  const review = readReview(rt.info.worktreePath)
  if (!review) return
  d.patch(rt, { done: true, meta: { ...rt.info.meta, reviewReady: true, verdict: review.verdict } }, "review_ready")
  d.pipelines.onReview(rt.info.id, review.verdict)
  const authorId = rt.info.parentId
  const author = authorId ? d.runtimes.get(authorId) : undefined
  if (!author) return
  d.setMeta(author, { reviewVerdict: review.verdict, reviewReadyId: rt.info.id })
  if (author.info.meta.autoApply && review.verdict === "changes_requested") {
    const rounds = (author.info.meta.reviewRounds as number) ?? 1
    if (rounds <= ((author.info.meta.maxReviewRounds as number) ?? 2))
      void applyReview(d, rt.info.id).catch((e) => log("auto apply failed", String(e)))
  }
}

export async function applyReview(d: Daemon, reviewId: string) {
  const rv = d.rt(reviewId)
  const review = readReview(rv.info.worktreePath)
  if (!review) throw new ArcoError("not_ready", "That review has not been written yet.")
  const author = rv.info.parentId ? d.runtimes.get(rv.info.parentId) : undefined
  if (!author) throw new ArcoError("not_found", "The reviewed session no longer exists.")
  const text = feedbackPrompt(rv.info.agent, review)
  if (!author.pty || author.pty.exited) {
    if (!adapterFor(author.info.agent).canResume(author.info))
      throw new ArcoError("not_running", "The author session is not running and cannot be resumed.")
    spawnAgent(d, author, true)
    await Bun.sleep(4000)
  }
  await inject(d, author, text, true)
  d.patch(author, { done: false, status: "working" }, "review_applied")
  return { ok: true }
}

/** type text into a session as if pasted, then optionally press Enter. */
export async function inject(d: Daemon, rt: Runtime, text: string, submit: boolean) {
  if (!rt.pty || rt.pty.exited)
    throw new ArcoError("not_running", `Session ${rt.info.id} is not running.`, `arco resume ${rt.info.id}`)
  // given something to do: a retry arco was about to send isn't needed.
  cancelRetry(rt)
  // typing into a dialog answers it (Enter picks its default), so wait until the user has.
  await probeScreen(d, rt).catch(() => {})
  if (rt.info.meta.blocker && rt.info.meta.blocker !== "usage limit") {
    throw new ArcoError(
      "blocked",
      `${rt.info.id} is showing a ${String(rt.info.meta.blocker)} dialog; answer it first so arco doesn't type into it.`,
      `arco attach ${rt.info.id}`,
    )
  }
  const body = text.replace(/\r?\n/g, "\r")
  if (rt.mirror.bracketedPaste) rt.pty.write(`\x1b[200~${text}\x1b[201~`)
  else rt.pty.write(body)
  if (submit) {
    // Codex takes an Enter that closely follows pasted text as part of the paste (at 150 ms it
    // never submits); 800 ms after, it does. other agents don't mind the wait.
    await Bun.sleep(800)
    if (!rt.pty || rt.pty.exited) return
    rt.pty.write("\r")
  }
}
