/**
 * Small text graphics shared by the dashboard and the Activity tab: usage meters for plan limits,
 * sparklines that stand on one baseline, and fixed-width number columns.
 */
import { C } from "./theme.ts"

export interface Cell {
  ch: string
  fg: string
}

const EIGHTHS = ["", "▏", "▎", "▍", "▌", "▋", "▊", "▉"]
const BLOCKS = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"]

/** A horizontal meter: the used part in eighths of a cell, the rest as a faint track. */
export function meter(usedPercent: number, width: number): { fill: string; track: string } {
  const eighths = Math.round((Math.max(0, Math.min(100, usedPercent)) / 100) * width * 8)
  const full = Math.floor(eighths / 8)
  const part = EIGHTHS[eighths % 8]!
  const fill = "█".repeat(full) + part
  return { fill, track: "░".repeat(Math.max(0, width - full - (part ? 1 : 0))) }
}

/** How full a limit is, as a colour: calm, then a warning, then red near the end. */
export function limitColor(usedPercent: number): string {
  return usedPercent >= 90 ? C.red : usedPercent >= 75 ? C.yellow : C.accent
}

/** "in 6d 18h", "in 3h 20m", "in 45m"; null when the time isn't known. */
export function untilText(at: number | null, now = Date.now()): string | null {
  if (!at) return null
  const mins = Math.max(1, Math.round((at - now) / 60_000))
  if (mins < 60) return `in ${mins}m`
  if (mins < 24 * 60) return `in ${Math.floor(mins / 60)}h ${String(mins % 60).padStart(2, "0")}m`
  const days = Math.floor(mins / 1440)
  return `in ${days}d ${Math.floor((mins % 1440) / 60)}h`
}

export interface LimitRow {
  name: string
  /** The meter, or null for a window that has reset since it was read (its usage is gone). */
  bar: { fill: string; track: string; color: string } | null
  used: string
  reset: string
  /** The same, short, for a narrow column: "13%", "in 3h 05m". */
  pct: string
  until: string
}

/** Plan-limit windows as aligned rows: name, meter, "N% used", when it resets. */
export function limitRows(limits: { name: string; usedPercent: number; resetsAt: number | null }[] | null | undefined, barW: number, now = Date.now()): LimitRow[] {
  return (limits ?? []).map((l) => {
    if (l.resetsAt && l.resetsAt <= now) return { name: l.name, bar: null, used: "—", reset: "reset since read", pct: "—", until: "reset" }
    const m = meter(l.usedPercent, barW)
    const until = untilText(l.resetsAt, now)
    const pct = `${Math.round(l.usedPercent)}%`
    return { name: l.name, bar: { ...m, color: limitColor(l.usedPercent) }, used: `${pct} used`, reset: until ? `resets ${until}` : "", pct, until: until ?? "" }
  })
}

/**
 * One cell per day, every bar standing on the same baseline: a day without work is a faint floor
 * block, a day that isn't known is a faint gap.
 */
export function sparkCells(values: (number | null)[], color: string, max = Math.max(1, ...values.map((v) => v ?? 0))): Cell[] {
  return values.map((v) => {
    if (v === null) return { ch: " ", fg: C.faint }
    if (v <= 0) return { ch: "▁", fg: C.border }
    return { ch: BLOCKS[Math.min(7, Math.max(0, Math.ceil((v / max) * 8) - 1))]!, fg: color }
  })
}

/** Runs of cells with one colour, so a line needs few spans. */
export function runs(cells: Cell[]): Cell[] {
  const out: Cell[] = []
  for (const c of cells) {
    const last = out[out.length - 1]
    if (last && last.fg === c.fg) last.ch += c.ch
    else out.push({ ...c })
  }
  return out
}

/**
 * Key hints for a footer `width` cells wide, two spaces apart: the last `keep` always (back and
 * quit), the others in order, most useful first, as long as they fit.
 */
export function fitKeys(keys: string[], width: number, keep = 2): string {
  const tail = keys.slice(-keep)
  let used = tail.join("  ").length
  const head: string[] = []
  for (const k of keys.slice(0, -keep)) {
    if (used + k.length + 2 > width) break
    head.push(k)
    used += k.length + 2
  }
  return [...head, ...tail].join("  ")
}

/** fitKeys for hints written as one line, two spaces between keys. */
export const fitHints = (hints: string, width: number, keep = 2) => fitKeys(hints.split("  ").filter(Boolean), width, keep)

/** Pads or cuts text to exactly `w` cells. */
export const fit = (s: string, w: number) => (s.length > w ? (w > 1 ? s.slice(0, w - 1) + "…" : s.slice(0, w)) : s.padEnd(w))
export const right = (s: string, w: number) => (s.length > w ? s.slice(0, w) : s.padStart(w))

/** Text in lines of at most `w` cells, broken between words (a word longer than a line is cut). */
export function wrapWords(text: string, w: number): string[] {
  const lines: string[] = []
  let line = ""
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (!line) line = word
    else if (line.length + 1 + word.length <= w) line += " " + word
    else {
      lines.push(line)
      line = word
    }
    while (line.length > w) {
      lines.push(line.slice(0, w))
      line = line.slice(w)
    }
  }
  return line || !lines.length ? [...lines, line] : lines
}

/** A count in at most five characters: 812, 1.2k, 45k, 3.4M, 9.9B; a small fraction keeps one decimal. */
export function compact(n: number): string {
  const unit = (v: number, s: string) => `${v < 10 ? v.toFixed(1).replace(/\.0$/, "") : Math.round(v)}${s}`
  if (n >= 1e9) return unit(n / 1e9, "B")
  if (n >= 1e6) return unit(n / 1e6, "M")
  if (n >= 1e3) return unit(n / 1e3, "k")
  return Number.isInteger(n) ? String(n) : n.toFixed(1)
}

/**
 * A line chart in box-drawing lines, one line per series: each day is `step` columns, flat across
 * its value, and the turn to the next day's value is a corner and a vertical in the day's last
 * column. Lines are whole cells, so they stay straight in any font. Rows top to bottom; the bottom
 * row is zero and the top `max`. The first series is drawn last, on top where lines cross; a day
 * that isn't known is left blank.
 */
export function lineChart(series: { values: (number | null)[]; color: string }[], step: number, height: number): { rows: Cell[][]; max: number } {
  const days = Math.max(0, ...series.map((s) => s.values.length))
  const max = Math.max(1, ...series.flatMap((s) => s.values.map((v) => v ?? 0)))
  const rows: Cell[][] = Array.from({ length: height }, () => Array.from({ length: days * step }, () => ({ ch: " ", fg: C.faint })))
  const level = (v: number) => Math.round((v / max) * (height - 1))
  const put = (lvl: number, x: number, ch: string, fg: string) => (rows[height - 1 - lvl]![x] = { ch, fg })
  for (const s of [...series].reverse()) {
    for (let d = 0; d < days; d++) {
      const v = s.values[d]
      if (v === null || v === undefined) continue
      const y = level(v)
      const next = s.values[d + 1]
      const ends = next === null || next === undefined
      for (let x = 0; x < (ends ? step : step - 1); x++) put(y, d * step + x, "─", s.color)
      if (ends) continue
      const y2 = level(next)
      const x = d * step + step - 1
      if (y2 === y) put(y, x, "─", s.color)
      else {
        const up = y2 > y
        put(y, x, up ? "╯" : "╮", s.color)
        for (let l = Math.min(y, y2) + 1; l < Math.max(y, y2); l++) put(l, x, "│", s.color)
        put(y2, x, up ? "╭" : "╰", s.color)
      }
    }
  }
  return { rows, max }
}

/**
 * The value beside each chart row of counts, "" for rows left unlabelled: the top, the bottom, and
 * every other row between (never the row just under the top). Labels are whole numbers: from 10 up
 * a row's value is rounded, below 10 a row that falls between two whole numbers stays bare.
 */
export function axisLabels(max: number, height: number): string[] {
  return Array.from({ length: height }, (_, r) => {
    const fromBottom = height - 1 - r
    if (r !== 0 && (fromBottom % 2 !== 0 || r === 1)) return ""
    const v = height === 1 ? max : (max * fromBottom) / (height - 1)
    if (r !== 0 && v < 10 && Math.abs(v - Math.round(v)) > 1e-9) return ""
    return compact(Math.round(v))
  })
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]

/**
 * Dates under a chart whose days are `step` columns: each label starts at its day's column, the
 * month named on the first and where it changes, the last day as "today"; labels that would run
 * into the one before are left out.
 */
export function dayLabels(days: string[], step: number): string {
  const width = days.length * step
  let line = ""
  let month = ""
  const place = (i: number, text: string) => {
    const at = i * step
    if (at < line.length + (line ? 1 : 0) || at + text.length > width) return false
    line = line.padEnd(at) + text
    return true
  }
  const every = Math.max(1, Math.ceil(3 / step))
  // Today first from the right, so it always shows; then the rest left to right before it.
  const today = days.length - 1
  const todayAt = Math.max(0, width - 5)
  days.forEach((d, i) => {
    if (i === today || i % every !== 0) return
    if (i * step + 6 >= todayAt) return
    const m = MONTHS[Number(d.slice(5, 7)) - 1]!
    const day = String(Number(d.slice(8)))
    const text = m !== month ? `${m} ${day}` : day
    if (place(i, text)) month = m
  })
  return (line.padEnd(todayAt) + "today").slice(0, width).padEnd(width)
}

/** "Dec 3" for 2026-12-03. */
export const shortDate = (day: string) => `${MONTHS[Number(day.slice(5, 7)) - 1]} ${Number(day.slice(8))}`

/** A calendar cell by level: no work, then four strengths. */
export const HEAT = ["·", "░", "▒", "▓", "█"]

/**
 * How strong each day's cell is: 0 for no work, 1 to 4 by where the day falls among the days with
 * work (the busiest is always 4), null for a day that isn't known.
 */
export function heatLevels(values: (number | null)[]): (number | null)[] {
  const worked = values.filter((v): v is number => v !== null && v > 0)
  const max = Math.max(0, ...worked)
  return values.map((v) => {
    if (v === null) return null
    if (v <= 0) return 0
    if (v >= max) return 4
    const below = worked.filter((w) => w < v).length
    return 1 + Math.min(3, Math.floor((below * 4) / worked.length))
  })
}

/**
 * A calendar of the days, the last of which is today: `weeks` columns ending with this week, rows
 * Sunday to Saturday, each cell the day's index in `days` or null outside them. Each month is
 * named over the first column that starts in it, `cellW` columns to a week, where there's room.
 */
export function calendar(days: string[], weeks: number, cellW: number): { cells: (number | null)[][]; months: string } {
  const today = new Date(days[days.length - 1]! + "T12:00:00")
  const wd = today.getDay()
  const cells = Array.from({ length: 7 }, (_, r) =>
    Array.from({ length: weeks }, (_, c) => {
      const back = (weeks - 1 - c) * 7 + (wd - r)
      const i = days.length - 1 - back
      return back < 0 || i < 0 ? null : i
    }),
  )
  const starts: { at: number; name: string }[] = []
  let last = -1
  for (let c = 0; c < weeks; c++) {
    const sunday = new Date(today)
    sunday.setDate(today.getDate() - wd - (weeks - 1 - c) * 7)
    if (sunday.getMonth() !== last) starts.push({ at: c * cellW, name: MONTHS[sunday.getMonth()]! })
    last = sunday.getMonth()
  }
  // The first column's month is only a tail: it gives way when the next month starts right after.
  if (starts.length > 1 && starts[1]!.at <= starts[0]!.name.length) starts.shift()
  let months = ""
  for (const m of starts) {
    if (m.at < months.length + (months ? 1 : 0) || m.at + m.name.length > weeks * cellW) continue
    months = months.padEnd(m.at) + m.name
  }
  return { cells, months: months.padEnd(weeks * cellW) }
}

/** A model id as people say it: claude-opus-5-5 is "Opus 5.5"; other agents' ids as they are. */
export function modelName(model: string): string {
  if (model === "unknown") return "model not recorded"
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(\[1m\])?$/i.exec(model)
  if (!m) return model
  const family = m[1]![0]!.toUpperCase() + m[1]!.slice(1)
  return `${family} ${m[2]}${m[3] ? `.${m[3]}` : ""}${m[4] ? " (1M)" : ""}`
}
