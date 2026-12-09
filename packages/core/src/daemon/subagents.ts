/** sub-agents: children an agent starts, waits for, messages and pulls changes from. */
import path from "node:path"
import { existsSync, writeFileSync, rmSync } from "node:fs"
import type { Daemon } from "../daemon.ts"
import type { Conn, Runtime } from "./shared.ts"
import { ensureDir, paths, selfCommand, socketPath } from "../platform/paths.ts"
import { ArcoError } from "../protocol.ts"
import { adapterFor, type LaunchContext } from "../agents/adapters.ts"
import { PROVIDERS, watchRoots } from "../accounts/accounts.ts"
import * as G from "../git/git.ts"
import { loadUserConfig } from "../platform/config.ts"
import { isTaskType, TASK_TYPES } from "../accounts/profiles.ts"
import {
  childState,
  childView,
  finalMessage,
  reportKey,
  roleOf,
  SUBAGENT_LIMITS,
  SUBAGENT_ROLES,
  subagentPrompt,
  type PullResult,
  type SubagentTask,
} from "../coordination/subagents.ts"
import type { AgentKind, SessionInfo } from "../types.ts"
import { AGENT_TOOLS_UNASKED } from "../agents/mcp/agent.ts"
import { MCP_TOOLS } from "../agents/mcp/subagents.ts"
import { CHAT_TOOLS } from "../agents/mcp/chat.ts"
import { PR_TOOLS_ASKED, prTools } from "../agents/mcp/prs.ts"
import { createSession, spawnAgent } from "./processes.ts"
import { inject } from "./review.ts"
import { scanReposOf } from "./conflicts.ts"
import { workspaceOf } from "../coordination/workspace.ts"

/**
 * the arco tools (arco mcp) for an agent arco starts, unless it is as deep as sub-agents go. the arco agent gets its
 * own set, for running arco; those that only read or start work need no one's approval, the rest ask the user.
 */
export function mcpFor(info: SessionInfo): LaunchContext["mcp"] {
  if (info.kind !== "task" || info.agent === "shell") return null
  const env = { ARCO_SESSION_ID: info.id, ARCO_SOCKET: socketPath(), ARCO_HOME: paths.home }
  const argv = [...selfCommand(), "mcp"]
  // a chat's agent reads the chat (read_conversation), whatever else it has.
  const chat = info.meta.transport === "chat"
  if (info.meta.orchestrator === true)
    return { argv, env: { ...env, ARCO_MCP_TOOLS: chat ? "agent,chat" : "agent" }, allow: AGENT_TOOLS_UNASKED }
  if (!loadUserConfig().subagents.enabled || Number(info.meta.depth ?? 0) >= SUBAGENT_LIMITS.depth)
    return chat ? { argv, env: { ...env, ARCO_MCP_TOOLS: "chat" } } : null
  // all of arco's tools but merging a pull request, which its agent asks the user about first.
  const allow = [...MCP_TOOLS, ...prTools(false), ...(chat ? CHAT_TOOLS : [])]
    .map((t) => (t as { name: string }).name)
    .filter((n) => !PR_TOOLS_ASKED.includes(n))
  return { argv, env: chat ? { ...env, ARCO_MCP_TOOLS: "subagents,chat" } : env, allow }
}

/** an account by id (claude:work) or, with the agent given, by label. */
function accountFor(d: Daemon, name: unknown, agent: AgentKind | undefined) {
  const want = typeof name === "string" ? name.trim() : ""
  const all = d.store.listAccounts()
  const acc =
    all.find((a) => a.id === want) ?? (agent ? all.find((a) => a.provider === agent && a.label === want) : undefined)
  if (!acc)
    throw new ArcoError(
      "not_found",
      `No account ${want || "(empty)"}${agent ? ` for ${agent}` : ""}. list_accounts names them (e.g. claude:default).`,
    )
  return acc
}

export function children(d: Daemon, parentId: string): Runtime[] {
  return [...d.runtimes.values()].filter((r) => r.info.parentId === parentId && roleOf(r.info))
}

/** a sub-agent, checked to belong to the parent when one is given. */
export function childOf(d: Daemon, parentId: string | null | undefined, id: string): Runtime {
  const rt = d.rt(String(id ?? ""))
  if (!roleOf(rt.info)) throw new ArcoError("invalid_arguments", `${rt.info.id} is not a sub-agent.`)
  if (parentId && rt.info.parentId !== parentId)
    throw new ArcoError("not_found", `${rt.info.id} is not a sub-agent of ${parentId}.`)
  return rt
}

export async function startSubagents(
  d: Daemon,
  p: { parentId: string; tasks: SubagentTask[] },
): Promise<SessionInfo[]> {
  const parent = d.rt(String(p.parentId ?? ""))
  const pi = parent.info
  const tasks = Array.isArray(p.tasks) ? p.tasks : []
  if (!tasks.length) throw new ArcoError("missing_argument", "Give at least one task.")
  if (tasks.length > SUBAGENT_LIMITS.perCall)
    throw new ArcoError("invalid_arguments", `At most ${SUBAGENT_LIMITS.perCall} sub-agents per call.`)
  const depth = Number(pi.meta.depth ?? 0) + 1
  if (depth > SUBAGENT_LIMITS.depth) {
    throw new ArcoError(
      "too_deep",
      `Sub-agents nest ${SUBAGENT_LIMITS.depth} levels deep and ${pi.id} is already at the last level; do this work yourself.`,
    )
  }
  const live = children(d, pi.id).filter((r) => childState(r.info) !== "ended").length
  if (live + tasks.length > SUBAGENT_LIMITS.live) {
    throw new ArcoError(
      "too_many",
      `${pi.id} has ${live} sub-agents running; at most ${SUBAGENT_LIMITS.live} at once. Wait for some to finish, or stop ones you don't need.`,
    )
  }
  for (const t of tasks) {
    if (typeof t?.task !== "string" || !t.task.trim())
      throw new ArcoError("missing_argument", "Every sub-agent needs a task.")
    if (t.role !== undefined && !SUBAGENT_ROLES.includes(t.role))
      throw new ArcoError("invalid_arguments", `Unknown role ${t.role}; research or build.`)
    if (t.agent !== undefined && !(PROVIDERS as string[]).includes(t.agent))
      throw new ArcoError("invalid_arguments", `Unknown agent ${t.agent}; one of ${PROVIDERS.join(", ")}.`)
    // "auto": the least busy of the agent's accounts that isn't at its limit.
    if (t.account !== undefined && t.account !== null && t.account !== "auto") {
      // the account names its agent; a label alone needs the agent to say whose.
      const acc = accountFor(d, t.account, t.agent)
      if (t.agent !== undefined && t.agent !== acc.provider)
        throw new ArcoError(
          "invalid_arguments",
          `${acc.id} is a ${acc.provider} account; it can't run ${t.agent}. Leave agent out, or pick one of ${t.agent}'s accounts (list_accounts).`,
        )
      t.agent = acc.provider
      t.account = acc.id
    }
    if (t.type !== undefined && !isTaskType(t.type))
      throw new ArcoError(
        "invalid_arguments",
        `Unknown task type ${t.type}; one of ${TASK_TYPES.map((x) => x.id).join(", ")}.`,
      )
  }
  // build sub-agents branch from the parent's files as they are now, uncommitted changes included.
  let forkedAt: string | null = null
  if (tasks.some((t) => t.role === "build")) {
    if (!pi.repoPath)
      throw new ArcoError(
        "not_a_repo",
        workspaceOf(pi)
          ? `Build sub-agents work in a worktree of one repository, and ${pi.id} works across several. Use research sub-agents here.`
          : `Build sub-agents work in their own git worktree, and ${pi.worktreePath} is not in a git repository. Use research sub-agents here.`,
      )
    forkedAt = (await G.snapshot(pi.worktreePath, `refs/arco/snapshots/${pi.id}`)).commit
  }
  const started: SessionInfo[] = []
  for (const t of tasks) {
    const role = t.role ?? "research"
    const title = (t.title?.trim() || t.task.trim().split("\n")[0]!).slice(0, 80)
    const info = await createSession(
      d,
      {
        agent: t.agent,
        accountId: t.account,
        taskType: t.type,
        model: t.model || undefined,
        effort: t.effort || undefined,
        cwd: pi.worktreePath,
        worktree: role === "build",
        baseRef: role === "build" ? forkedAt! : undefined,
        parentId: pi.id,
        title,
        prompt: subagentPrompt({ role, task: t.task, parent: pi, canNest: depth < SUBAGENT_LIMITS.depth }),
        cols: pi.cols,
        rows: pi.rows,
      },
      {
        meta: { role, depth, task: t.task, askedAt: Date.now(), ...(forkedAt && role === "build" ? { forkedAt } : {}) },
      },
    )
    d.store.addEvent(pi.id, "subagent_started", { id: info.id, role, agent: info.agent })
    started.push(info)
  }
  return started
}

/** what a finished sub-agent said, from its agent's records, else its screen. */
export async function subagentMessage(d: Daemon, rt: Runtime): Promise<{ text: string; source: string } | null> {
  const i = rt.info
  const db =
    i.agent === "opencode"
      ? (watchRoots(d.store).find((r) => r.provider === "opencode" && (!i.accountId || r.accountId === i.accountId))
          ?.dir ?? null)
      : null
  const found = finalMessage(i, db ? path.join(db, "opencode.db") : null)
  if (found) return found
  await rt.mirror.snapshot(0)
  const screen = rt.mirror.screenText().trim()
  return screen ? { text: screen.split("\n").slice(-60).join("\n"), source: "screen" } : null
}

/** a build sub-agent's changes since it started (or since it was last pulled). */
export async function subagentChanges(rt: Runtime) {
  const i = rt.info
  const base = String(i.meta.pulledCommit ?? i.meta.forkedAt ?? "")
  if (roleOf(i) !== "build" || !base || !existsSync(i.worktreePath)) return null
  const snap = await G.snapshot(i.worktreePath, `refs/arco/snapshots/${i.id}`)
  return {
    since: i.meta.pulledCommit ? "last pull" : "start",
    files: await G.changedFiles(i.worktreePath, base, snap.commit),
  }
}

export async function subagentReport(d: Daemon, rt: Runtime, withMessage: boolean) {
  const v = childView(rt.info)
  const done = v.state === "finished" || v.state === "ended"
  const message = withMessage && done ? await subagentMessage(d, rt) : null
  const changes = done ? await subagentChanges(rt).catch(() => null) : null
  if (message) d.setMeta(rt, { reported: reportKey(rt.info) })
  return { ...v, message, changes }
}

/**
 * wait until every sub-agent has finished its turn or ended, or with `any` until one has, or until
 * the timeout. one waiting on a person (a permission or trust prompt) keeps the wait going: the user
 * answers it in arco and the parent carries on. without ids: the parent's sub-agents that are
 * working or haven't been reported since they finished.
 */
export async function waitSubagents(
  d: Daemon,
  conn: Conn,
  p: { parentId: string; ids?: string[]; any?: boolean; timeoutMs?: number },
) {
  const parent = d.rt(String(p.parentId ?? ""))
  const pending = (r: Runtime) => {
    const s = childState(r.info)
    return s === "running" || s === "needs_input" || r.info.meta.reported !== reportKey(r.info)
  }
  const rts = p.ids?.length
    ? p.ids.map((id) => childOf(d, parent.info.id, id))
    : children(d, parent.info.id).filter(pending)
  const timeout = Math.min(Math.max(Number(p.timeoutMs ?? 600_000), 1000), 3_600_000)
  const deadline = Date.now() + timeout
  let timedOut = false
  while (rts.length) {
    const states = rts.map((r) => childState(r.info))
    const running = states.filter((s) => s === "running" || s === "needs_input").length
    if (!running) break
    if (p.any && states.some((s) => s === "finished" || s === "failed" || s === "ended" || s === "limited")) break
    if (conn.socket.destroyed || d.stopping) break
    if (Date.now() >= deadline) {
      timedOut = true
      break
    }
    await Bun.sleep(400)
  }
  const agents = []
  for (const r of rts) agents.push(await subagentReport(d, r, true))
  return { timedOut, agents }
}

/** send a sub-agent more work (or an answer); it counts as running until it ends that turn. */
export async function messageSubagent(d: Daemon, p: { parentId?: string; id: string; text: string }) {
  const rt = childOf(d, p.parentId, p.id)
  const text = String(p.text ?? "").trim()
  if (!text) throw new ArcoError("missing_argument", "Give the message to send.")
  if (!rt.pty || rt.pty.exited) {
    if (!adapterFor(rt.info.agent).canResume(rt.info))
      throw new ArcoError("not_running", `${rt.info.id} has ended and can't be resumed.`)
    spawnAgent(d, rt, true)
    for (let i = 0; i < 40 && (!rt.pty || rt.info.status === "starting"); i++) await Bun.sleep(250)
    await Bun.sleep(1500)
  }
  await inject(d, rt, text, true)
  // a limit its records reported is for the records to lift: asked again, it is at work until they
  // say how this turn went.
  const lift = rt.info.meta.blockerFrom === "records" ? { blocker: null, blockerFrom: null, lastError: null } : {}
  d.patch(
    rt,
    {
      done: false,
      ...(rt.info.meta.blockerFrom === "records" ? { status: "working" as const, attention: null } : {}),
      meta: { ...rt.info.meta, ...lift, askedAt: Date.now() },
    },
    "subagent_message",
  )
  return childView(rt.info)
}

/**
 * bring a build sub-agent's changes into its parent's checkout: a three-way merge of the parent's
 * files and the sub-agent's, from where the sub-agent started (or was last pulled). the result is
 * written as uncommitted changes; conflicting files keep both sides between conflict markers.
 */
export async function pullSubagent(d: Daemon, p: { parentId?: string; id: string }): Promise<PullResult> {
  const child = childOf(d, p.parentId, p.id)
  const c = child.info
  if (roleOf(c) !== "build")
    throw new ArcoError(
      "invalid_state",
      `${c.id} is a research sub-agent; it doesn't change files. Read its findings instead.`,
    )
  const parent = d.rt(c.parentId!)
  const base = String(c.meta.pulledCommit ?? c.meta.forkedAt ?? "")
  if (!base || !c.repoPath)
    throw new ArcoError("invalid_state", `arco doesn't know where ${c.id} started, so it can't pull its changes.`)
  if (!existsSync(c.worktreePath))
    throw new ArcoError("not_found", `${c.id}'s worktree ${c.worktreePath} no longer exists.`)
  if (!existsSync(parent.info.worktreePath))
    throw new ArcoError("not_found", `${parent.info.id}'s checkout ${parent.info.worktreePath} no longer exists.`)
  const theirs = await G.snapshot(c.worktreePath, `refs/arco/snapshots/${c.id}`)
  const files = await G.changedFiles(c.worktreePath, base, theirs.commit)
  if (!files.length) return { status: "nothing", files, conflicts: [] as string[] }
  const ours = await G.snapshot(parent.info.worktreePath, `refs/arco/snapshots/${parent.info.id}`)
  const mt = await G.git(
    ["merge-tree", "--write-tree", "--name-only", "--no-messages", `--merge-base=${base}`, ours.commit, theirs.commit],
    { cwd: c.repoPath, allowFail: true },
  )
  if (mt.code !== 0 && mt.code !== 1)
    throw new ArcoError("git_failed", `git merge-tree failed (it needs git 2.40 or newer): ${mt.stderr.trim()}`)
  const [tree, ...rest] = mt.stdout.trim().split("\n")
  const conflicts = mt.code === 1 ? [...new Set(rest.map((l) => l.trim()).filter(Boolean))] : []
  const diff = await G.git(["diff", "--binary", "--no-color", "--no-ext-diff", "--no-renames", ours.tree, tree!], {
    cwd: c.repoPath,
  })
  if (diff.stdout.trim()) {
    const patchFile = path.join(ensureDir(paths.sessionDir(c.id)), `pull-${Date.now()}.patch`)
    writeFileSync(patchFile, diff.stdout)
    try {
      const ap = await G.git(["apply", "--whitespace=nowarn", patchFile], {
        cwd: parent.info.worktreePath,
        allowFail: true,
      })
      if (ap.code !== 0)
        throw new ArcoError(
          "apply_failed",
          `Could not write ${c.id}'s changes into ${parent.info.worktreePath}: ${ap.stderr.trim()}`,
        )
    } finally {
      rmSync(patchFile, { force: true })
    }
  }
  d.setMeta(child, { pulledCommit: theirs.commit, pulledAt: Date.now() })
  d.store.addEvent(parent.info.id, "subagent_pulled", { from: c.id, files: files.length, conflicts })
  scanReposOf(d, parent.info, 0)
  return { status: conflicts.length ? "conflicts" : diff.stdout.trim() ? "applied" : "nothing", files, conflicts }
}
