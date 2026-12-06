/**
 * the arco agent as the daemon keeps it: one chat session at a time (meta.orchestrator), run by the agent, account and
 * model of the user's "agent" profile, in arco's own folder (paths.agent), with the tools for running arco
 * (agents/mcp/agent.ts). sessions it starts carry its id (meta.startedBy); when one finishes a turn or needs the
 * user, the news is gathered and typed into its chat once it's between turns, and the user isn't typing there.
 */
import path from "node:path"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import type { Daemon } from "../daemon.ts"
import { type Conn, type Runtime, log } from "./shared.ts"
import { paths } from "../platform/paths.ts"
import { ArcoError } from "../protocol.ts"
import { adapterFor } from "../agents/adapters.ts"
import { loadSettings } from "../accounts/profiles.ts"
import { loadUserConfig } from "../platform/config.ts"
import * as G from "../git/git.ts"
import type { NotifyKind } from "../platform/notify.ts"
import { childState, childView, type ChildState } from "../coordination/subagents.ts"
import {
  AGENT_INSTRUCTIONS,
  agentUpdatePrompt,
  type AgentUpdate,
  type SessionReport,
} from "../coordination/orchestrator.ts"
import type { AgentKind, CreateSessionParams, SessionInfo } from "../types.ts"
import { createSession, spawnAgent } from "./processes.ts"
import { subagentMessage } from "./subagents.ts"
import { inject } from "./review.ts"
import { delivered } from "./prs.ts"

/** agents that can run the arco agent: the ones that take arco's tools over MCP. */
export const AGENT_CAPABLE: AgentKind[] = ["claude", "codex", "opencode", "antigravity", "grok"]

/** the user typed into the chat this recently: news waits, so it doesn't land in the middle of what they type. */
const TYPING_QUIET_MS = 8000

/** the arco agent's session: the newest one, if any. */
export function agentRuntime(d: Daemon): Runtime | null {
  let best: Runtime | null = null
  for (const rt of d.runtimes.values())
    if (rt.info.meta.orchestrator === true && (!best || rt.info.createdAt > best.info.createdAt)) best = rt
  return best
}

/** writes the arco agent's folder: its instructions for every agent that reads them; its notes stay. */
function prepareFolder(): string {
  const dir = paths.agent
  mkdirSync(dir, { recursive: true })
  for (const f of ["AGENTS.md", "CLAUDE.md", "GEMINI.md"]) writeFileSync(path.join(dir, f), AGENT_INSTRUCTIONS)
  const notes = path.join(dir, "NOTES.md")
  if (!existsSync(notes)) writeFileSync(notes, "# Notes\n\nWhat the arco agent keeps between conversations.\n")
  return dir
}

/**
 * the arco agent, running: the one there is (resumed when it isn't running), or a new one with the "agent" profile,
 * or what's given. `fresh` starts a new conversation, and the old one stays in arco's history.
 */
export async function startAgent(
  d: Daemon,
  p: {
    agent?: AgentKind
    accountId?: string | null
    model?: string
    effort?: string
    fresh?: boolean
    cols?: number
    rows?: number
  },
): Promise<SessionInfo> {
  const cur = agentRuntime(d)
  if (cur && !p.fresh) {
    if (cur.pty && !cur.pty.exited) return d.view(cur)
    if (existsSync(cur.info.worktreePath) && adapterFor(cur.info.agent).canResume(cur.info)) {
      prepareFolder()
      cur.stopRequested = false
      cur.mirror.write(`\x1b[2m[arco] resuming the arco agent's conversation…\x1b[0m\r\n`)
      spawnAgent(d, cur, true)
      return d.view(cur)
    }
  }
  if (cur) {
    // a new conversation: the old one is kept, out of the way.
    cur.stopRequested = true
    cur.pty?.kill(false)
    d.setMeta(cur, { orchestrator: false, orchestratorUntil: Date.now() })
  }
  const prof = loadSettings().profiles.agent
  const profAgent = prof.agent && prof.agent !== "auto" ? prof.agent : null
  const agent = p.agent ?? profAgent ?? loadUserConfig().agents.default
  if (!AGENT_CAPABLE.includes(agent))
    throw new ArcoError(
      "invalid_arguments",
      `The arco agent runs on an agent that takes arco's tools: ${AGENT_CAPABLE.join(", ")}.`,
      "arco settings set agent --agent claude",
    )
  const fits = profAgent === agent
  const params: CreateSessionParams = {
    agent,
    accountId: p.accountId !== undefined ? p.accountId : fits && prof.account ? prof.account : undefined,
    model: p.model ?? (fits ? (prof.model ?? undefined) : undefined),
    effort: p.effort ?? (fits ? (prof.effort ?? undefined) : undefined),
    cwd: prepareFolder(),
    worktree: false,
    title: "arco agent",
    cols: p.cols,
    rows: p.rows,
  }
  const s = await createSession(d, params, { meta: { orchestrator: true } })
  d.store.addEvent(s.id, "agent_started", { agent, accountId: s.accountId, fresh: Boolean(p.fresh) })
  return s
}

/** a session as the arco agent sees it: its state, its last message, its changes and the end of its screen. */
export async function sessionReport(d: Daemon, rt: Runtime): Promise<SessionReport> {
  const i = rt.info
  const v = childView(i)
  await rt.mirror.snapshot(0)
  const screen = rt.mirror
    .screenText()
    .split("\n")
    .map((l) => l.trimEnd())
    .filter(Boolean)
    .slice(-25)
    .join("\n")
  const settled = v.state !== "running"
  const message = settled ? await subagentMessage(d, rt).catch(() => null) : null
  let changes: SessionReport["changes"] = null
  if (i.repoPath && existsSync(i.worktreePath)) {
    try {
      const snap = await G.snapshot(i.worktreePath, `refs/arco/snapshots/${i.id}`)
      const base = (i.baseRef && (await G.mergeBase(i.worktreePath, i.baseRef, snap.commit))) ?? snap.head
      if (base) changes = await G.changedFiles(i.worktreePath, base, snap.commit)
    } catch {}
  }
  return {
    id: i.id,
    title: i.title,
    agent: i.agent,
    accountId: i.accountId,
    model: typeof i.meta.model === "string" ? i.meta.model : null,
    project: path.basename(i.repoPath ?? i.worktreePath),
    worktreePath: i.worktreePath,
    branch: i.branch,
    status: i.status,
    state: v.state,
    done: i.done,
    needs: v.needs,
    error: v.error,
    message,
    changes,
    screen,
  }
}

/**
 * wait until each session has finished its turn, needs the user, failed, is at its limit or ended (`any`: until one
 * has), or until the timeout. a session asked something since it last finished counts as working.
 */
export async function waitSessions(
  d: Daemon,
  conn: Conn,
  p: { ids: string[]; any?: boolean; timeoutMs?: number },
): Promise<{ timedOut: boolean; sessions: SessionReport[] }> {
  const ids = Array.isArray(p.ids) ? p.ids.map(String) : []
  if (!ids.length) throw new ArcoError("missing_argument", "Which sessions? Give their ids.")
  const rts = ids.map((id) => d.rt(id))
  const timeout = Math.min(Math.max(Number(p.timeoutMs ?? 600_000), 1000), 3_600_000)
  const deadline = Date.now() + timeout
  const settled = (s: ChildState) => s !== "running"
  let timedOut = false
  for (;;) {
    const states = rts.map((r) => childState(r.info))
    if (p.any ? states.some(settled) : states.every(settled)) break
    if (conn.socket.destroyed || d.stopping) break
    if (Date.now() >= deadline) {
      timedOut = true
      break
    }
    await Bun.sleep(400)
  }
  const sessions: SessionReport[] = []
  for (const r of rts) sessions.push(await sessionReport(d, r))
  return { timedOut, sessions }
}

/** a new session the arco agent starts: one of the user's sessions, marked as the agent's so it hears about it. */
export async function startForAgent(d: Daemon, p: CreateSessionParams & { from: string }): Promise<SessionInfo> {
  const from = d.rt(String(p.from ?? ""))
  if (from.info.meta.orchestrator !== true)
    throw new ArcoError("invalid_arguments", `${from.info.id} isn't the arco agent.`)
  const { from: _, ...params } = p
  if (!params.prompt?.trim()) throw new ArcoError("missing_argument", "Give the session its task (prompt).")
  return createSession(d, { ...params, kind: "task" }, { meta: { startedBy: from.info.id } })
}

/** what each kind of news is, for the arco agent. */
const WHAT: Partial<Record<NotifyKind, string>> = {
  finished: "finished its turn",
  approval: "needs the user to approve something",
  input: "needs the user to answer",
  failed: "failed",
  limit: "hit its usage limit",
}

/**
 * a session the arco agent started has news: noted for its chat, and typed in when it's between turns. the latest
 * news of each session wins; a session's own news while the agent is busy waits for it.
 */
export function agentUpdate(d: Daemon, rt: Runtime, kind: NotifyKind) {
  const what = WHAT[kind]
  const orch = agentRuntime(d)
  if (!what || !orch || orch === rt || rt.info.meta.startedBy !== orch.info.id) return
  const pending = pendingOf(orch).filter((u) => u.id !== rt.info.id)
  const blocker = typeof rt.info.meta.blocker === "string" ? rt.info.meta.blocker : null
  d.setMeta(orch, { agentUpdates: [...pending, { id: rt.info.id, kind, blocker, at: Date.now() }] })
  void deliverAgentUpdates(d, orch)
}

interface Pending {
  id: string
  kind: NotifyKind
  /** what it needs from the user, when that's a dialog arco named (folder trust, sign in…). */
  blocker?: string | null
  at: number
}

const pendingOf = (rt: Runtime): Pending[] =>
  Array.isArray(rt.info.meta.agentUpdates) ? (rt.info.meta.agentUpdates as Pending[]) : []

export const hasAgentUpdates = (rt: Runtime) => pendingOf(rt).length > 0

/** types the gathered news into the arco agent's chat, when it waits and the user isn't typing there. */
export async function deliverAgentUpdates(d: Daemon, rt: Runtime) {
  const list = pendingOf(rt)
  if (rt.delivering) return void (rt.deliverMissed = true)
  const i = rt.info
  if (!list.length || d.stopping || !rt.pty || rt.pty.exited || i.status !== "waiting" || i.attention) return
  const typing = [...rt.channels].some((ch) => ch.interactive && Date.now() - ch.claimedAt < TYPING_QUIET_MS)
  if (typing) {
    setTimeout(() => void deliverAgentUpdates(d, rt), TYPING_QUIET_MS)
    return
  }
  d.setMeta(rt, { agentUpdates: [] })
  rt.delivering = true
  try {
    const updates: AgentUpdate[] = []
    for (const u of list) {
      const s = d.runtimes.get(u.id)
      if (!s) continue
      const said = u.kind === "finished" ? ((await subagentMessage(d, s).catch(() => null))?.text ?? null) : null
      // a dialog only the user can answer: say which, and where.
      const what =
        u.kind === "input" && u.blocker && u.blocker !== "usage limit"
          ? `needs the user to answer a ${u.blocker} prompt (in arco: they open the session and answer it)`
          : (WHAT[u.kind] ?? u.kind)
      updates.push({ id: s.info.id, title: s.info.title, what, said })
    }
    if (!updates.length) return
    await inject(d, rt, agentUpdatePrompt(updates), true)
    d.setMeta(rt, { askedAt: Date.now() })
    d.store.addEvent(i.id, "agent_updates", { sessions: updates.map((u) => u.id) })
  } catch (e) {
    // a dialog is up: the news waits for the next chance.
    d.setMeta(rt, { agentUpdates: [...list, ...pendingOf(rt)] })
    log(`arco agent ${i.id}: news not typed: ${(e as Error).message}`)
  } finally {
    delivered(d, rt)
  }
}
