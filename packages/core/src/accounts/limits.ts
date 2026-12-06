/**
 * when a plan's usage limit resets, from what the agent reported: the windows in its records
 * (Codex, Antigravity), or the message it showed when it hit the limit ("resets 5:40am",
 * "try again in 2 hours 3 minutes", "try again at 5:40 PM"). null when neither says: arco never
 * guesses a reset time.
 */
import type { UsageInfo } from "../types.ts"

export interface LimitReset {
  /** epoch ms. */
  at: number
  /** reported: a limit window's reset time in the agent's records. message: read from what it said. */
  source: "reported" | "message"
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"]
const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"]
const UNIT_MS: Record<string, number> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000 }

/** the reset of a window that is used up, from the agent's records. */
export function resetFromLimits(limits: UsageInfo["limits"] | undefined, now = Date.now()): LimitReset | null {
  const full = (limits ?? []).filter((l) => l.usedPercent >= 99.5 && l.resetsAt && l.resetsAt > now)
  if (!full.length) return null
  // every full window has to reset before the agent can work again.
  return { at: Math.max(...full.map((l) => l.resetsAt!)), source: "reported" }
}

/** the reset a limit message names, as of `ref` (when the message was shown). */
export function resetFromText(text: string, ref = Date.now()): LimitReset | null {
  if (!text) return null
  // an epoch after a bar: "Claude AI usage limit reached|1764000000".
  const epoch = /limit[^|\n]{0,40}\|(\d{10})\b/i.exec(text)
  if (epoch) return future(Number(epoch[1]) * 1000, ref)

  // in so long: "try again in 3 days 2 hours 15 minutes", "resets in 2h 13m".
  const rel =
    /\b(?:try again|resets?|available again)\s+in\s+((?:\d+\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b(?:\s*,?\s*(?:and\s+)?)?)+)/i.exec(
      text,
    )
  if (rel) {
    let ms = 0
    for (const m of rel[1]!.matchAll(/(\d+)\s*([a-z]+)/gi)) ms += Number(m[1]) * (UNIT_MS[m[2]!.toLowerCase()[0]!] ?? 0)
    return ms > 0 ? { at: ref + ms, source: "message" } : null
  }

  // at a time, maybe on a day, maybe in a named zone: "resets 5:40am", "resets Dec 9, 5am
  // (Asia/Calcutta)", "try again at 5:40 PM", "try again at Sep 15th, 2026 8:00 PM".
  const abs =
    /\b(?:resets?|try again|available again)\s+(?:at\s+|on\s+)?(?:(sun|mon|tue|wed|thu|fri|sat)[a-z]*\.?,?\s+)?(?:(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(?:(\d{4}),?\s+)?(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?(?:\s*\(([A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)+|UTC|GMT)\))?/i.exec(
      text,
    )
  if (!abs) return null
  const [, wd, mon, day, year, hh, mm, ap, tz] = abs
  // a bare number is no time: it needs am/pm or minutes.
  if (!ap && mm === undefined) return null
  let hour = Number(hh)
  const minute = Number(mm ?? 0)
  if (ap) {
    if (hour < 1 || hour > 12) return null
    hour = (hour % 12) + (/^p/i.test(ap) ? 12 : 0)
  } else if (hour > 23) return null
  if (minute > 59) return null
  const zone = tz && validZone(tz) ? tz : localZone()
  const today = wallDate(ref, zone)
  if (mon) {
    const month = MONTHS.indexOf(mon.toLowerCase())
    let y = year ? Number(year) : today.y
    let at = zonedToEpoch(y, month, Number(day), hour, minute, zone)
    // no year given and the date is behind us: next year's.
    if (!year && at < ref - 86_400_000) at = zonedToEpoch(++y, month, Number(day), hour, minute, zone)
    return future(at, ref)
  }
  let at = zonedToEpoch(today.y, today.m, today.d, hour, minute, zone)
  if (wd) {
    const want = WEEKDAYS.indexOf(wd.toLowerCase())
    const ahead = (want - today.wd + 7) % 7
    at = zonedToEpoch(today.y, today.m, today.d + ahead, hour, minute, zone)
    if (at <= ref) at = zonedToEpoch(today.y, today.m, today.d + ahead + 7, hour, minute, zone)
  } else if (at <= ref) at = zonedToEpoch(today.y, today.m, today.d + 1, hour, minute, zone)
  return future(at, ref)
}

function future(at: number, ref: number): LimitReset | null {
  return Number.isFinite(at) && at > ref ? { at, source: "message" } : null
}

function localZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"
}

function validZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz })
    return true
  } catch {
    return false
  }
}

/** the calendar date (and weekday) at `at` in `zone`. */
function wallDate(at: number, zone: string): { y: number; m: number; d: number; wd: number } {
  const w = wall(at, zone)
  return { y: w.y, m: w.m, d: w.d, wd: new Date(Date.UTC(w.y, w.m, w.d)).getUTCDay() }
}

function wall(at: number, zone: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  }).formatToParts(new Date(at))
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0)
  return {
    y: get("year"),
    m: get("month") - 1,
    d: get("day"),
    h: get("hour") % 24,
    mi: get("minute"),
    s: get("second"),
  }
}

/** the instant a wall-clock time in `zone` names (days past the month's end roll over). */
export function zonedToEpoch(y: number, m: number, d: number, h: number, mi: number, zone: string): number {
  const asUtc = Date.UTC(y, m, d, h, mi)
  const offset = (at: number) => {
    const w = wall(at, zone)
    return Date.UTC(w.y, w.m, w.d, w.h, w.mi, w.s) - at
  }
  let at = asUtc - offset(asUtc)
  // across a change of offset (daylight saving), the first guess is off by the change.
  const again = asUtc - offset(at)
  if (again !== at) at = again
  return at
}
