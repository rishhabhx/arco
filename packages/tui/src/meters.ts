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

/** Pads or cuts text to exactly `w` cells. */
export const fit = (s: string, w: number) => (s.length > w ? (w > 1 ? s.slice(0, w - 1) + "…" : s.slice(0, w)) : s.padEnd(w))
export const right = (s: string, w: number) => (s.length > w ? s.slice(0, w) : s.padStart(w))
