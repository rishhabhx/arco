/**
 * one agent behind a chat: its process, spoken to in its own structured protocol (Claude Code's stream-json, Codex's
 * app-server, ACP for the rest), so arco draws the conversation itself instead of the agent's terminal UI. a driver
 * reports what happens through DriverEvents and knows nothing of the chat around it (daemon/chat.ts).
 */
import type { AgentKind, UsageInfo } from "../types.ts"

export interface DriverEvents {
  /** more of a reply being written; `id` names the reply. */
  text(id: string, delta: string): void
  /** a reply as it ended up (replaces what the pieces made). */
  message(id: string, text: string): void
  /** the agent's thinking, as much as it shows: more of it, or all of it. */
  thinking(id: string, text: string, done: boolean): void
  /** a tool call started or ended. */
  tool(t: {
    id: string
    name: string
    title: string
    status: "running" | "done" | "failed"
    output?: string | null
  }): void
  /** the agent asks whether something may run; resolves with the user's answer. */
  approve(a: {
    id: string
    tool: string
    detail: string
    canAlways: boolean
  }): Promise<{ allow: boolean; always: boolean }>
  /** the agent's own conversation id, once known: the chat goes on with it after a restart. */
  session(id: string): void
  /** the model the agent says it runs. */
  model(m: string): void
  /** the turn's tokens: input (all of it, cached too), of which cached, and output. */
  usage(u: { input: number; output: number; cached: number | null; costUSD: number | null }): void
  /** plan limits, when the agent says them mid-turn. */
  limits(l: UsageInfo["limits"]): void
  /** something went wrong that the user should see. */
  error(message: string): void
}

export interface DriverOptions {
  agent: AgentKind
  cwd: string
  env: Record<string, string>
  model: string | null
  effort: string | null
  /** the agent's own conversation to go on with. */
  resumeId: string | null
  /** what the agent is told before anything (the arco agent's instructions), as a file. */
  instructionsFile: string | null
  /** arco's tools, as an MCP server; `allow`: the ones that never ask. */
  mcp: { command: string; args: string[]; env: Record<string, string>; allow?: string[] } | null
  /**
   * the arco agent: arco's tools, reading files and writing its notes, and nothing else the agent would load (the
   * user's plugins, skills, hooks and other MCP servers, its coding tools). it gives the work to sessions, and each
   * message costs a third of the tokens.
   */
  lean?: boolean
}

export interface TurnResult {
  /** completed, interrupted, failed. */
  end: string
}

export interface ChatDriver {
  readonly agent: AgentKind
  /** starts the agent and its conversation (a new one, or resumeId); throws when it can't open resumeId's. */
  start(): Promise<void>
  /** once started: it went on with resumeId's conversation (an agent that can't open one starts a new one). */
  readonly resumed: boolean
  /** one turn: resolves when the agent has finished answering. */
  turn(text: string, opts: { model: string | null; effort: string | null }): Promise<TurnResult>
  /** stops the turn under way. */
  interrupt(): Promise<void>
  /** the agent's process is gone, or will be shortly. */
  stop(): void
  readonly alive: boolean
}

/** a tool call's input, in a line: the command, the file, the pattern, or the first of its fields. */
export function inputLine(name: string, input: any): string {
  if (!input || typeof input !== "object") return typeof input === "string" ? oneLine(input) : name
  const pick =
    input.command ??
    input.cmd ??
    input.file_path ??
    input.path ??
    input.filePath ??
    input.pattern ??
    input.url ??
    input.query ??
    input.description ??
    input.prompt ??
    input.title ??
    null
  if (typeof pick === "string" || Array.isArray(pick)) return oneLine(Array.isArray(pick) ? pick.join(" ") : pick)
  const first = Object.entries(input).find(([, v]) => typeof v === "string" && v)
  return first ? `${first[0]}: ${oneLine(String(first[1]))}` : name
}

export const oneLine = (s: string, max = 160) => {
  const t = s.replace(/\s+/g, " ").trim()
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}

/** the end of a tool's output, as much as a chat shows. */
export function outputTail(v: unknown, max = 600): string | null {
  let s: string
  if (v === null || v === undefined) return null
  if (typeof v === "string") s = v
  else if (Array.isArray(v))
    s = v
      .map((c: any) => (typeof c === "string" ? c : typeof c?.text === "string" ? c.text : ""))
      .filter(Boolean)
      .join("\n")
  else if (typeof v === "object" && typeof (v as any).text === "string") s = (v as any).text
  else s = JSON.stringify(v)
  s = s.trim()
  if (!s) return null
  return s.length > max ? `…${s.slice(-max)}` : s
}
