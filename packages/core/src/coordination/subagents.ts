/**
 * sub-agents: agents an agent starts through arco, as visible sessions nested under it.
 *
 *   research  works read-only in the parent's checkout and reports back in its final message.
 *   build     works in its own worktree, branched from the parent's current files (uncommitted
 *             changes included); the parent brings its work in with a three-way merge (pull).
 *
 * every agent arco starts gets these as tools from the `arco` MCP server (arco mcp, mcp.ts); the
 * CLI has the same as arco spawn / wait / result / pull.
 *
 * a sub-agent has finished when it ends a turn that started after it was last given work, and needs
 * a person when it shows a permission or other prompt. its answer is its last message, from where
 * its agent records it: the turn-end hook (Claude, Codex), the transcript or rollout, OpenCode's
 * database; the screen only as a last resort, and then it says so.
 */
import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs"
import { Database } from "bun:sqlite"
import type { AgentKind, ChangedFile, SessionInfo, TaskType, TurnFailure } from "../types.ts"
import { antigravityLastText } from "../agents/antigravity.ts"

export type SubagentRole = "research" | "build"
export const SUBAGENT_ROLES: SubagentRole[] = ["research", "build"]

export const SUBAGENT_LIMITS = {
  /** sub-agents one call may start. */
  perCall: 6,
  /** sub-agents one parent may have running at once. */
  live: 8,
  /** how deep sub-agents may nest: a sub-agent's sub-agents are the last level. */
  depth: 2,
}

export interface SubagentTask {
  task: string
  role?: SubagentRole
  title?: string
  type?: TaskType
  agent?: AgentKind
  /** an account id (claude:work), or a label of the agent's provider; its agent follows from an id. */
  account?: string
  model?: string
  effort?: string
}

/**
 * running: working on it. finished: ended its turn. failed: its turn ended on an error (arco
 * already tried once more after a passing one). needs_input: a prompt waits for a person.
 * limited: stopped by its plan's usage limit. ended: its process is gone.
 */
export type ChildState = "running" | "finished" | "failed" | "needs_input" | "limited" | "ended"

export interface ChildView {
  id: string
  title: string
  agent: AgentKind
  model: string | null
  role: SubagentRole
  state: ChildState
  status: SessionInfo["status"]
  /** what it is waiting on, when state is needs_input. */
  needs: string | null
  /** the error its turn ended on, when state is failed. */
  error: string | null
  worktreePath: string
  branch: string | null
}

export function roleOf(info: SessionInfo): SubagentRole | null {
  const r = info.meta.role
  return r === "research" || r === "build" ? r : null
}

export function childState(info: SessionInfo): ChildState {
  if (["exited", "failed", "stopped", "detached"].includes(info.status)) return "ended"
  if (info.status === "queued" || info.status === "starting") return "running"
  if (info.meta.blocker === "usage limit") return "limited"
  const asked = Number(info.meta.askedAt ?? info.createdAt)
  const ended = Number(info.meta.turnEndedAt ?? 0)
  const failed = info.meta.turnFailed as TurnFailure | null | undefined
  // a retry arco is about to send keeps it running.
  if (failed && info.status === "waiting" && ended >= asked) return failed.retryAt ? "running" : "failed"
  if ((info.attention && info.attention !== "error") || info.meta.blocker) return "needs_input"
  return info.status === "waiting" && ended >= asked ? "finished" : "running"
}

/** changes when there is something new to report: another finished turn, or the end of the process. */
export function reportKey(info: SessionInfo): string {
  return `${childState(info)}:${String(info.meta.turnEndedAt ?? "")}:${String(info.exitCode ?? "")}`
}

export function childView(info: SessionInfo): ChildView {
  const state = childState(info)
  let needs: string | null = null
  if (state === "needs_input") {
    needs =
      typeof info.meta.blocker === "string"
        ? `a ${info.meta.blocker} prompt`
        : info.attention === "permission"
          ? "a permission prompt"
          : "an answer"
  }
  return {
    id: info.id,
    title: info.title,
    agent: info.agent,
    model: typeof info.meta.model === "string" ? info.meta.model : null,
    role: roleOf(info) ?? "research",
    state,
    status: info.status,
    needs,
    error:
      state === "failed"
        ? (info.meta.turnFailed as TurnFailure).message || (info.meta.turnFailed as TurnFailure).error
        : null,
    worktreePath: info.worktreePath,
    branch: info.branch,
  }
}

/** the prompt a sub-agent starts with: who started it, how it works, and how its answer is used. */
export function subagentPrompt(o: {
  role: SubagentRole
  task: string
  parent: SessionInfo
  branch?: string | null
  canNest: boolean
}) {
  const parentTask = o.parent.meta.task ?? o.parent.prompt ?? o.parent.title
  const lines = [
    `You are a sub-agent. Another agent (arco session ${o.parent.id}) started you to help with its work.`,
    "",
    "Your task:",
    o.task.trim(),
    "",
  ]
  // the other agent's task reads like instructions; it is there to explain the task, not to follow.
  if (parentTask)
    lines.push(
      `For context only, the other agent's own task (not yours, don't act on it): "${oneLine(String(parentTask), 300)}"`,
      "",
    )
  if (o.role === "research") {
    lines.push(
      "How to work: investigate only. You share the other agent's checkout, so don't edit, create or delete files and don't run commands that change them (no installs, formatters or git commands that write).",
      "When you're done, end your turn with your findings as your final message: it is handed back to the agent that started you, word for word. Be specific and complete: file paths with line numbers, names, commands, numbers, and what you're unsure of.",
    )
  } else {
    lines.push(
      `How to work: you have your own git worktree${o.branch ? ` (branch ${o.branch})` : ""}, started from the other agent's current files. Make the changes there; you don't need to commit. The other agent will bring your changes into its checkout.`,
      "When you're done, end your turn with a short summary as your final message: what you changed and why, how you checked it, and anything left undone. It is handed back to the agent that started you.",
    )
  }
  lines.push(
    "",
    o.canNest
      ? "Do the work yourself. Start sub-agents of your own (arco tools) only if your task splits into several large, independent parts."
      : "Don't start sub-agents of your own.",
  )
  return lines.join("\n")
}

function oneLine(s: string, max: number) {
  const t = s.replace(/\s+/g, " ").trim()
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}

export type MessageSource = "hook" | "transcript" | "rollout" | "database" | "screen"

/**
 * the sub-agent's final message for the turn it was asked for, from its agent's own records.
 * null: nothing recorded yet (the caller can fall back to the screen).
 */
export function finalMessage(
  info: SessionInfo,
  opencodeDb: string | null,
): { text: string; source: MessageSource } | null {
  const asked = Number(info.meta.askedAt ?? info.createdAt)
  const at = Number(info.meta.lastMessageAt ?? 0)
  const hooked =
    typeof info.meta.lastMessage === "string" && info.meta.lastMessage.trim() && at >= asked
      ? info.meta.lastMessage
      : null
  if (hooked) return { text: hooked, source: "hook" }
  const file = typeof info.meta.transcriptPath === "string" ? info.meta.transcriptPath : null
  if (info.agent === "claude" && file) {
    const text = claudeLastText(file)
    if (text) return { text, source: "transcript" }
  }
  if (info.agent === "codex" && file) {
    const text = codexLastText(file)
    if (text) return { text, source: "rollout" }
  }
  if (info.agent === "opencode" && opencodeDb && info.agentSessionId) {
    const text = opencodeLastText(opencodeDb, info.agentSessionId)
    if (text) return { text, source: "database" }
  }
  if (info.agent === "antigravity" && file) {
    const text = antigravityLastText(file)
    if (text) return { text, source: "transcript" }
  }
  return null
}

/** the last few MB of a file as lines (transcripts can be large; the answer is at the end). */
function tailLines(file: string, maxBytes = 4 * 1024 * 1024): string[] {
  if (!existsSync(file)) return []
  const size = statSync(file).size
  const start = Math.max(0, size - maxBytes)
  const buf = Buffer.alloc(size - start)
  const fd = openSync(file, "r")
  try {
    readSync(fd, buf, 0, buf.length, start)
  } finally {
    closeSync(fd)
  }
  const lines = buf.toString("utf8").split("\n")
  if (start > 0) lines.shift()
  return lines
}

function parse(line: string): any {
  try {
    return JSON.parse(line)
  } catch {
    return null
  }
}

/** Claude transcripts: the text of the last assistant message of the main thread (one message spans several lines). */
export function claudeLastText(file: string): string | null {
  const lines = tailLines(file)
  let id: string | null = null
  const parts: string[] = []
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!
    if (!line.includes('"assistant"')) {
      // a real user prompt ends the search: everything before it answers an earlier turn.
      if (id === null || !line.includes('"user"')) continue
      const o = parse(line)
      if (o?.type === "user" && !o.isSidechain && !o.isMeta && typeof o.message?.content === "string") break
      continue
    }
    const o = parse(line)
    if (o?.type !== "assistant" || o.isSidechain) continue
    const texts = (Array.isArray(o.message?.content) ? o.message.content : [])
      .filter((c: any) => c?.type === "text" && typeof c.text === "string")
      .map((c: any) => c.text as string)
    if (!texts.length) {
      if (id !== null && o.message?.id !== id) break
      continue
    }
    if (id === null) id = o.message?.id ?? ""
    else if (o.message?.id !== id) break
    parts.unshift(...texts)
  }
  const text = parts.join("\n").trim()
  return text || null
}

/** Codex rollouts: the last turn's final message (task_complete), else the last assistant message. */
export function codexLastText(file: string): string | null {
  const lines = tailLines(file)
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!
    if (!line.includes("task_complete") && !line.includes('"assistant"')) continue
    const o = parse(line)
    const p = o?.payload
    if (
      o?.type === "event_msg" &&
      p?.type === "task_complete" &&
      typeof p.last_agent_message === "string" &&
      p.last_agent_message.trim()
    )
      return p.last_agent_message.trim()
    if (o?.type === "response_item" && p?.type === "message" && p.role === "assistant") {
      const text = (Array.isArray(p.content) ? p.content : [])
        .filter((c: any) => typeof c?.text === "string")
        .map((c: any) => c.text)
        .join("\n")
        .trim()
      if (text) return text
    }
  }
  return null
}

/** OpenCode: the text parts of the session's last assistant message that has any. */
export function opencodeLastText(dbFile: string, sessionId: string): string | null {
  if (!existsSync(dbFile)) return null
  let db: Database | null = null
  try {
    db = new Database(dbFile, { readonly: true })
    const rows = db
      .query("select data from session_message where session_id = ? and type = 'assistant' order by seq desc limit 20")
      .all(sessionId) as { data: string }[]
    for (const r of rows) {
      const d = parse(r.data)
      const text = (Array.isArray(d?.content) ? d.content : [])
        .filter((c: any) => c?.type === "text" && typeof c.text === "string")
        .map((c: any) => c.text)
        .join("\n")
        .trim()
      if (text) return text
    }
  } catch {
  } finally {
    db?.close()
  }
  return null
}

// ---------------------------------------------------------------- reports (for agents and the CLI)

export interface ChildReport extends ChildView {
  message: { text: string; source: string } | null
  changes: { since: string; files: ChangedFile[] } | null
}

export interface WaitResult {
  timedOut: boolean
  agents: ChildReport[]
}

export interface PullResult {
  status: "applied" | "conflicts" | "nothing"
  files: ChangedFile[]
  conflicts: string[]
}

function label(v: { id: string; agent: string; model: string | null; title: string }, role: string) {
  return `${v.id} · ${role} · ${v.agent}${v.model ? ` ${v.model}` : ""} · ${v.title}`
}

function fileLines(files: ChangedFile[], max = 40) {
  const lines = files
    .slice(0, max)
    .map((f) => `  ${f.status} ${f.path}${f.additions !== null ? `  +${f.additions} -${f.deletions ?? 0}` : ""}`)
  if (files.length > max) lines.push(`  … and ${files.length - max} more`)
  return lines
}

export function formatStarted(list: SessionInfo[]): string {
  const lines = [`Started ${list.length} sub-agent${list.length === 1 ? "" : "s"}:`]
  for (const s of list) {
    const role = roleOf(s) ?? "research"
    const model = typeof s.meta.model === "string" ? s.meta.model : null
    lines.push(
      `  ${label({ ...s, model }, role)}${role === "build" ? `\n      own worktree ${s.worktreePath}${s.branch ? ` (${s.branch})` : ""}` : ""}`,
    )
  }
  lines.push(
    "",
    "They work in parallel, each as its own session the user can watch in arco. Call wait to get their results.",
  )
  return lines.join("\n")
}

/** one sub-agent's report; `max` cuts a long final message (the full text comes from get_result / arco result). */
export function formatReport(r: ChildReport, max = Infinity): string {
  const lines = [`## ${label(r, r.role)}`]
  if (r.state === "finished") lines.push("Finished its turn.")
  else if (r.state === "failed")
    lines.push(
      `Its turn ended on an error: ${r.error ?? "unknown"}. Message it to try again, or stop it and give the task to another agent or model.`,
    )
  else if (r.state === "ended") lines.push(`Its process ended (${r.status}).`)
  else if (r.state === "limited")
    lines.push(
      "Hit its plan's usage limit and can't go on until it resets. Stop it and give the task to another agent or model.",
    )
  else if (r.state === "needs_input")
    lines.push(
      `Waiting for a person: ${r.needs ?? "an answer"}. The user can answer it in arco (arco attach ${r.id}), or you can stop it.`,
    )
  else lines.push("Still working.")
  if (r.message) {
    if (r.message.source === "screen")
      lines.push("(Its agent kept no record of a final message; this is the end of its screen.)")
    const text = r.message.text
    lines.push(
      "",
      text.length > max
        ? `${text.slice(0, max)}\n… ${text.length - max} more characters: get the full result for ${r.id}.`
        : text,
    )
  } else if (r.state === "finished" || r.state === "ended") lines.push("", "No final message was recorded.")
  if (r.changes) {
    const n = r.changes.files.length
    lines.push("")
    if (!n) lines.push(`No file changes since its ${r.changes.since}.`)
    else
      lines.push(
        `Changed ${n} file${n === 1 ? "" : "s"} since its ${r.changes.since} (in ${r.worktreePath}):`,
        ...fileLines(r.changes.files),
        `Bring them into your checkout by pulling ${r.id}'s changes.`,
      )
  }
  return lines.join("\n")
}

export function formatWait(w: WaitResult, max = 6000): string {
  if (!w.agents.length) return "No sub-agents are working, and none has anything new to report."
  const parts = w.agents.map((a) => formatReport(a, max))
  const pending = w.agents.filter((a) => a.state === "running" || a.state === "needs_input")
  if (w.timedOut)
    parts.push(
      `Timed out with ${pending.length} not done yet (${pending.map((a) => a.id).join(", ")}). Wait again to keep waiting.`,
    )
  return parts.join("\n\n")
}

export function formatPull(id: string, r: PullResult): string {
  if (r.status === "nothing")
    return r.files.length ? `Your checkout already has ${id}'s changes.` : `${id} has no changes to pull.`
  const lines = [
    `Pulled ${id}'s changes into your checkout as uncommitted changes (${r.files.length} file${r.files.length === 1 ? "" : "s"}):`,
    ...fileLines(r.files),
  ]
  if (r.conflicts.length) {
    lines.push(
      "",
      `${r.conflicts.length} file${r.conflicts.length === 1 ? "" : "s"} conflicted with your own changes and now hold both sides between <<<<<<< and >>>>>>> markers; resolve them:`,
      ...r.conflicts.map((f) => `  ${f}`),
    )
  }
  return lines.join("\n")
}
