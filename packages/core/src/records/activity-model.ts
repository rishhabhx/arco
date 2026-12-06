/** Activity as arco counts it: each record's prompts, turns and tokens per day and per model, the reports built from them, and the counting they share. */
import type { AgentKind, SessionInfo } from "../types.ts"

export interface DayCounts {
  prompts: number
  turns: number
  tokens: number
}

/**
 * Tokens by kind. `total` is what the graphs count: everything but cache reads. A kind an agent's
 * records don't give is null.
 */
export interface TokenParts {
  total: number
  input: number
  output: number
  cacheRead: number | null
  cacheWrite: number | null
}

/** One agent conversation's work per day, from its record file. */
export interface RecordActivity {
  file: string
  agent: "claude" | "codex" | "antigravity"
  accountId: string
  nativeId: string | null
  cwd: string | null
  days: Map<string, DayCounts>
  /** Tokens per model per day; "unknown" where the record doesn't name the model. */
  models: Map<string, Map<string, TokenParts>>
}

export interface ActivityEvent {
  sessionId: string
  ts: number
  type: "review_requested" | "review_ready" | "merge" | "pr"
  verdict?: string | null
  status?: string | null
}

export interface ActivitySeries {
  key: string
  label: string
  agent: AgentKind | null
  /** One value per day, oldest first; null where the day's number isn't known. */
  prompts: (number | null)[]
  turns: (number | null)[]
  tokens: (number | null)[]
}

/** One model's tokens over the window, for one agent. */
export interface ModelUsage {
  agent: AgentKind
  model: string
  /** Tokens per day (cache reads left out, as in the other graphs), oldest first. */
  tokens: number[]
  input: number
  output: number
  cacheRead: number | null
  cacheWrite: number | null
}

export interface ActivityReport {
  /** Local dates (YYYY-MM-DD), oldest first. */
  days: string[]
  byAgent: ActivitySeries[]
  /** Every model that used tokens in the window, most tokens first. */
  byModel: ModelUsage[]
  byAccount: (ActivitySeries & {
    accountId: string
    costUSD: number | null
    costSource: string
    limits: SessionInfo["meta"]["usage"] | null
  })[]
  byProject: (ActivitySeries & { projectId: string; live: { working: number; waiting: number; attention: number } })[]
  reviews: { requested: number[]; approved: number[]; changesRequested: number[]; merges: number[]; prs: number[] }
  /** What isn't known and why, shown under the graphs. */
  notes: string[]
}

/** A longer view of the work: every agent's work per day, and what the days add up to. */
export interface ActivityHistory {
  /** Local dates (YYYY-MM-DD), oldest first, ending today. */
  days: string[]
  /** Every agent's work per day, together. */
  prompts: number[]
  turns: number[]
  tokens: number[]
  /**
   * The first day the records have work on, or null when they have none. The days before it are
   * unknown rather than idle: the agents remove old records.
   */
  first: string | null
  /** Days with any work. */
  activeDays: number
  longestStreak: number
  /** Days with work in a row up to today, or up to yesterday while today has none yet. */
  currentStreak: number
  /** Agent conversations with any work over the days. */
  conversations: number
  /** Every model over the days, most tokens first. */
  byModel: ModelUsage[]
}

export const dayKey = (ms: number) => {
  const d = new Date(ms)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`
}

export function lastDays(n: number, now = Date.now()): string[] {
  const out: string[] = []
  const d = new Date(now)
  d.setHours(12, 0, 0, 0) // midday: DST shifts never skip or repeat a date
  for (let i = n - 1; i >= 0; i--) out.push(dayKey(d.getTime() - i * 86_400_000))
  return out
}

export function textOfUserMessage(m: any): boolean {
  const c = m?.content
  if (typeof c === "string") return c.trim().length > 0 && !c.startsWith("<command-") && !c.startsWith("<local-command")
  return Array.isArray(c) && c.some((b: any) => b?.type === "text")
}

export interface FileState {
  rec: RecordActivity
  /** The start of the window it was read for: a wider window reads it again. */
  since: number
  /** Just past the last whole line read. */
  offset: number
  /** Claude: tokens per message id (a message is written more than once as it streams). */
  messages: Map<string, { day: string; model: string; parts: TokenParts }>
  /** Codex: the last running totals, to turn totals into per-day amounts, and the model in use. */
  last: TokenParts
  model: string | null
  /** Claude: message ids first seen in carried lines, counted for the account they came from. */
  carriedMessages: Set<string>
}

export const noTokens = (): TokenParts => ({ total: 0, input: 0, output: 0, cacheRead: null, cacheWrite: null })

/** Adds b into a; a kind stays unknown only while neither knows it. */
export function addParts(a: TokenParts, b: TokenParts) {
  a.total += b.total
  a.input += b.input
  a.output += b.output
  if (b.cacheRead !== null) a.cacheRead = (a.cacheRead ?? 0) + b.cacheRead
  if (b.cacheWrite !== null) a.cacheWrite = (a.cacheWrite ?? 0) + b.cacheWrite
}

export function addModel(rec: RecordActivity, model: string, day: string, p: TokenParts) {
  let byDay = rec.models.get(model)
  if (!byDay) rec.models.set(model, (byDay = new Map()))
  let t = byDay.get(day)
  if (!t) byDay.set(day, (t = noTokens()))
  addParts(t, p)
}

export function bump(rec: RecordActivity, day: string): DayCounts {
  let d = rec.days.get(day)
  if (!d) rec.days.set(day, (d = { prompts: 0, turns: 0, tokens: 0 }))
  return d
}
