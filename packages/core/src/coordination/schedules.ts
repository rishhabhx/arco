/**
 * prompts and pipelines that start on a schedule ([[schedules]] in a repository's arco.toml), and
 * when each is next due. a schedule never runs just because arco first saw it; a time missed while
 * the computer was off runs once when it's back.
 *
 *   [[schedules]]
 *   name = "deps"
 *   every = "day 03:00"          # 30m, 6h, 2d, day 03:00, week mon 09:00
 *   prompt = "Update the dependencies, run the tests, and open a pull request if they pass"
 *   agent = "claude"             # optional, as are model and type
 *   # or: pipeline = "ship" and task = "…"
 */
import { zonedToEpoch } from "../accounts/limits.ts"

export interface ScheduleDef {
  name: string
  every: string
  prompt?: string
  agent?: string
  model?: string
  type?: string
  pipeline?: string
  task?: string
}

export type Every =
  | { kind: "interval"; ms: number }
  | { kind: "daily"; hour: number; minute: number }
  | { kind: "weekly"; weekday: number; hour: number; minute: number }

const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"]

/** how often: "30m", "6h", "2d", "day 03:00", "week mon 09:00"; null when it isn't one of those. */
export function parseEvery(s: string): Every | null {
  const t = s.trim().toLowerCase()
  const iv = /^(\d+)\s*(m|min|minutes?|h|hours?|d|days?)$/.exec(t)
  if (iv) {
    const n = Number(iv[1])
    const ms = n * (iv[2]!.startsWith("d") ? 86_400_000 : iv[2]!.startsWith("h") ? 3_600_000 : 60_000)
    // less often than every 5 minutes: each run starts an agent.
    return ms >= 5 * 60_000 ? { kind: "interval", ms } : null
  }
  const at = (h: string, m: string) => {
    const hour = Number(h)
    const minute = Number(m)
    return hour < 24 && minute < 60 ? { hour, minute } : null
  }
  const day = /^(?:day|daily)\s+(\d{1,2}):(\d{2})$/.exec(t)
  if (day) {
    const a = at(day[1]!, day[2]!)
    return a ? { kind: "daily", ...a } : null
  }
  const week = /^(?:week|weekly)\s+(sun|mon|tue|wed|thu|fri|sat)[a-z]*\s+(\d{1,2}):(\d{2})$/.exec(t)
  if (week) {
    const a = at(week[2]!, week[3]!)
    return a ? { kind: "weekly", weekday: WEEKDAYS.indexOf(week[1]!), ...a } : null
  }
  return null
}

/** what's wrong with a schedule, or null. */
export function checkSchedule(s: Partial<ScheduleDef>, pipelines: string[]): string | null {
  if (!s.name || !/^[\w-]+$/.test(s.name)) return "a schedule needs a name of letters, digits, - and _"
  if (!s.every || !parseEvery(s.every))
    return `${s.name}: every is 30m, 6h, 2d, "day 03:00" or "week mon 09:00" (at least every 5 minutes)`
  if (s.pipeline) {
    if (!s.task) return `${s.name}: a pipeline schedule needs a task`
    if (!pipelines.includes(s.pipeline)) return `${s.name}: no pipeline ${s.pipeline}`
  } else if (!s.prompt) return `${s.name}: give a prompt (or a pipeline and its task)`
  return null
}

/**
 * the time it's due after `since` (its last run, or when arco first saw it): the next interval
 * end, or the next daily or weekly time after it, local time.
 */
export function dueAfter(
  every: Every,
  since: number,
  zone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
): number {
  if (every.kind === "interval") return since + every.ms
  const d = new Date(since)
  const y = d.getFullYear()
  const mo = d.getMonth()
  const day = d.getDate()
  for (let i = 0; i < 8 * 7; i++) {
    const at = zonedToEpoch(y, mo, day + i, every.hour, every.minute, zone)
    const weekday = new Date(at).getDay()
    if (at > since && (every.kind === "daily" || weekday === every.weekday)) return at
  }
  return Number.POSITIVE_INFINITY
}
