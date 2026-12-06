/** what the record watcher reports for each agent's sessions, and what reading every agent's records shares: the line reader, the status rules, the error kinds. */
import type { AccountProvider, UsageInfo } from "../types.ts"
import { readLines } from "./lines.ts"

export interface WatchRoot {
  provider: AccountProvider
  accountId: string
  /** Claude: config dir. Codex: CODEX_HOME. OpenCode: its data dir (holding opencode.db). Antigravity: ~/.gemini/antigravity-cli. */
  dir: string
}

export type ObservedStatus = "working" | "waiting" | "idle"

export interface Observed {
  key: string
  agent: AccountProvider
  accountId: string
  nativeId: string
  cwd: string
  title: string | null
  branch: string | null
  /** where the agent runs, as far as its records say: "VS Code", "terminal", "desktop app", "SDK"… */
  where: string | null
  status: ObservedStatus
  startedAt: number | null
  lastActivityAt: number
  usage: UsageInfo | null
  source: string
  /** when the last turn ended, where the records say so exactly (OpenCode). */
  turnEndedAt?: number | null
  /** that turn ended on an error, as the records give it; `limit` when it was a plan's usage limit. */
  turnError?: { limit: boolean; message: string; type?: string } | null
  /**
   * the status is the agent's own, from its record of the running process (Claude Code's sessions/<pid>.json),
   * as of `statusAt`; otherwise it's arco's reading of the transcript.
   */
  statusFrom?: "agent"
  statusAt?: number
  /** it's stopped on a question or a permission for the user, by its own account. */
  asks?: boolean
  /** its process is running (true), or has ended since arco saw it running (false); unknown when not set. */
  running?: boolean
}

/** an agent's own error for running out of its plan (not a passing rate limit it retries). */
export function isLimitError(type: string, message: string): boolean {
  return (
    /(free|usage|quota|plan)[-_. ]?limit/i.test(type) ||
    /usage limit|free usage|today['’]s free messages|quota (exceeded|reached)|hit your ([\w-]+ )?limit|(weekly|5-hour|daily|monthly) limit/i.test(
      message,
    )
  )
}

/**
 * an error that ended a turn but is likely gone a minute later: a per-minute rate limit, an
 * overloaded or failing server, a response cut off. not a plan's limit, a sign-in or a bad request.
 */
export function isTransientError(type: string, message: string): boolean {
  if (isLimitError(type, message)) return false
  return (
    /rate[-_ ]?limit|overloaded|server[-_ ]?error|timeout|unavailable/i.test(type) ||
    /\b(429|500|502|503|504|529)\b|too many requests|rate limit|requests per minute|overloaded|temporarily unavailable|stopped arriving|timed out/i.test(
      message,
    )
  )
}

/** how long to wait before trying such a turn again: what the error asks for, else a minute. */
export function retryDelayMs(message: string): number {
  const m =
    /(?:retry|try again)\s+(?:after|in)\s+(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?)?\b/i.exec(
      message,
    )
  let ms = 60_000
  if (m) {
    const n = Number(m[1])
    const unit = (m[2] ?? "s").toLowerCase()
    ms = unit.startsWith("ms") || unit.startsWith("milli") ? n : unit.startsWith("m") ? n * 60_000 : n * 1000
  }
  return Math.min(5 * 60_000, Math.max(10_000, Math.round(ms)))
}

export const EMPTY_TOKENS = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 })

/** a working session that has written nothing for this long was most likely closed mid-turn. */
export const STALE_WORKING_MS = 10 * 60_000

/** a waiting session untouched for this long is shown as idle (it may have been closed). */
export const IDLE_MS = 45 * 60_000

export interface FileCursor {
  size: number
  mtimeMs: number
  /** just past the last whole line read. */
  offset: number
}

/** how long a pass reads before it lets the daemon serve its clients, and how much between checks. */
export const SLICE_MS = 20

export const SLICE_BYTES = 4 * 1024 * 1024

/** reads what was appended since the cursor, a line at a time; a rewritten (shorter) file is read again. */
export async function readAppended(
  file: string,
  cur: FileCursor,
  size: number,
  onLine: (line: string) => void,
  pace: () => Promise<void>,
) {
  if (size < cur.offset) cur.offset = 0
  for (;;) {
    const r = readLines(file, cur.offset, size, onLine, SLICE_BYTES)
    cur.offset = r.end
    if (!r.more) return
    await pace()
  }
}

export function liveStatus(turn: "working" | "waiting", lastActivityAt: number, now: number): ObservedStatus {
  const age = now - lastActivityAt
  if (turn === "working") return age > STALE_WORKING_MS ? "idle" : "working"
  return age > IDLE_MS ? "idle" : "waiting"
}

export function textOfUserMessage(m: any): boolean {
  // a prompt the user typed (string or text blocks), not a tool result fed back to the model.
  const c = m?.content
  if (typeof c === "string") return c.trim().length > 0 && !c.startsWith("<command-") && !c.startsWith("<local-command")
  return Array.isArray(c) && c.some((b: any) => b?.type === "text")
}
