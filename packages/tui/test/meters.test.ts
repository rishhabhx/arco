import { expect, test } from "bun:test"
import {
  axisLabels,
  calendar,
  compact,
  dayLabels,
  fit,
  fitKeys,
  heatLevels,
  limitRows,
  lineChart,
  meter,
  modelName,
  right,
  runs,
  shortDate,
  sparkCells,
  untilText,
  wrapWords,
} from "../src/ui/meters.ts"
import { C } from "../src/ui/theme.ts"

test("a meter is always exactly its width, filled in eighths of a cell", () => {
  for (const pct of [0, 1, 12.5, 33, 50, 99, 100, 140, -5]) {
    for (const w of [1, 10, 17, 24]) {
      const m = meter(pct, w)
      expect([...m.fill].length + m.track.length).toBe(w)
    }
  }
  expect(meter(50, 10)).toEqual({ fill: "█████", track: "░░░░░" })
  expect(meter(0, 4)).toEqual({ fill: "", track: "░░░░" })
  expect(meter(100, 4)).toEqual({ fill: "████", track: "" })
  // 12.5% of 10 cells is 1¼ cells: one full block and a quarter one.
  expect(meter(12.5, 10).fill).toBe("█▎")
})

test("limit rows: used and reset text line up; a window that has reset since shows no meter", () => {
  const now = Date.UTC(2026, 0, 1)
  const rows = limitRows(
    [
      { name: "5h", usedPercent: 12.5, resetsAt: now + 3 * 3_600_000 + 5 * 60_000 },
      { name: "weekly", usedPercent: 91, resetsAt: now + 6 * 86_400_000 + 18 * 3_600_000 },
      { name: "old", usedPercent: 50, resetsAt: now - 1000 },
      { name: "no reset", usedPercent: 76, resetsAt: null },
    ],
    10,
    now,
  )
  expect(rows.map((r) => [r.name, r.used, r.reset])).toEqual([
    ["5h", "13% used", "resets in 3h 05m"],
    ["weekly", "91% used", "resets in 6d 18h"],
    ["old", "—", "reset since read"],
    ["no reset", "76% used", ""],
  ])
  expect(rows.map((r) => [r.pct, r.until])).toEqual([
    ["13%", "in 3h 05m"],
    ["91%", "in 6d 18h"],
    ["—", "reset"],
    ["76%", ""],
  ])
  expect(rows[0]!.bar!.color).toBe(C.accent)
  expect(rows[1]!.bar!.color).toBe(C.red)
  expect(rows[2]!.bar).toBeNull()
  expect(rows[3]!.bar!.color).toBe(C.yellow)
  expect(untilText(null, now)).toBeNull()
  expect(untilText(now + 45 * 60_000, now)).toBe("in 45m")
})

test("sparklines stand on one baseline: no work is a floor block, unknown is a gap", () => {
  const cells = sparkCells([null, 0, 1, 4, 8], "#fff")
  expect(cells.map((c) => c.ch).join("")).toBe(" ▁▁▄█")
  expect(cells[0]!.fg).toBe(C.faint)
  expect(cells[1]!.fg).toBe(C.border)
  expect(cells[4]!.fg).toBe("#fff")
  // one span per colour run.
  expect(runs(cells).map((r) => r.ch)).toEqual([" ", "▁", "▁▄█"])
})

test("columns: text is padded or cut to its width, numbers sit on the right", () => {
  expect(fit("claude", 8)).toBe("claude  ")
  expect(fit("antigravity", 8)).toBe("antigra…")
  expect(right("1.2k", 7)).toBe("   1.2k")
  expect(right("12345678", 7)).toHaveLength(7)
  expect(wrapWords("tokens leave out cache reads", 12)).toEqual(["tokens leave", "out cache", "reads"])
  expect(wrapWords("abcdefghij", 4)).toEqual(["abcd", "efgh", "ij"])
  expect(wrapWords("", 4)).toEqual([""])
  // footer keys: the first ones that fit, then back and quit whatever the width.
  const keys = ["n new", "⏎ type", "r review", "m merge", "esc back", "q quit"]
  expect(fitKeys(keys, 80)).toBe("n new  ⏎ type  r review  m merge  esc back  q quit")
  expect(fitKeys(keys, 34)).toBe("n new  ⏎ type  esc back  q quit")
  expect(fitKeys(keys, 10)).toBe("esc back  q quit")
})

const text = (rows: { ch: string }[][]) => rows.map((r) => r.map((c) => c.ch).join(""))

test("a line chart is box-drawing lines: flat across each day, a corner and a vertical between days", () => {
  // three days, three columns each, five rows: 0, then 4 (the top), then 2.
  const { rows, max } = lineChart([{ values: [0, 4, 2], color: "#fff" }], 3, 5)
  expect(max).toBe(4)
  expect(text(rows)).toEqual([
    "  ╭──╮   ", // 4
    "  │  │   ",
    "  │  ╰───", // 2
    "  │      ",
    "──╯      ", // 0
  ])
  // every cell of a line is one whole box-drawing character: nothing partial to look ragged.
  expect(rows.every((r) => r.length === 9)).toBe(true)
  expect(rows.flat().every((c) => " ─│╭╮╰╯".includes(c.ch))).toBe(true)
})

test("a line chart leaves unknown days blank, and the first series lies on top", () => {
  const { rows } = lineChart(
    [
      { values: [2, 2], color: "#a" },
      { values: [2, null], color: "#b" },
    ],
    2,
    3,
  )
  expect(text(rows)[0]).toBe("────")
  expect(rows[0]!.every((c) => c.fg === "#a")).toBe(true)
  // one column per day still joins the days: just the corners.
  expect(text(lineChart([{ values: [0, 1, 0], color: "#fff" }], 1, 2).rows)).toEqual(["╭╮ ", "╯╰─"])
})

test("chart labels: values at the top, bottom and every other row; dates fit under their days", () => {
  expect(axisLabels(139, 5)).toEqual(["139", "", "70", "", "0"])
  // the row under the top stays bare, so two labels never touch.
  expect(axisLabels(122, 6)).toEqual(["122", "", "", "49", "", "0"])
  // counts: no "1.5 prompts" between whole numbers.
  expect(axisLabels(3, 5)).toEqual(["3", "", "", "", "0"])
  expect(axisLabels(4, 5)).toEqual(["4", "", "2", "", "0"])
  expect(axisLabels(1, 16).filter(Boolean)).toEqual(["1", "0"])
  expect(axisLabels(25_500_000_000, 5)).toEqual(["26B", "", "13B", "", "0"])
  const days = ["2026-11-28", "2026-11-29", "2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04"]
  const wide = dayLabels(days, 6)
  expect(wide).toHaveLength(42)
  // "Nov 28" takes the 29th's room.
  expect(wide.trim().split(/\s+/)).toEqual(["Nov", "28", "30", "Dec", "1", "2", "3", "today"])
  expect(wide.indexOf("Dec 1")).toBe(18)
  // narrow days: fewer labels, never overlapping, today still last.
  const narrow = dayLabels(days, 2)
  expect(narrow).toHaveLength(14)
  expect(narrow.endsWith("today")).toBe(true)
})

test("numbers and model names read the way people say them", () => {
  expect([
    compact(812),
    compact(1234),
    compact(45_600),
    compact(3_400_000),
    compact(9_900_000_000),
    compact(2.5),
  ]).toEqual(["812", "1.2k", "46k", "3.4M", "9.9B", "2.5"])
  expect(modelName("claude-opus-5-5")).toBe("Opus 5.5")
  expect(modelName("claude-sonnet-4-5-20250929")).toBe("Sonnet 4.5")
  expect(modelName("claude-haiku-4")).toBe("Haiku 4")
  expect(modelName("gpt-6-luna")).toBe("gpt-6-luna")
  expect(modelName("unknown")).toBe("model not recorded")
})

test("a calendar of days: weeks across ending with today's, Sunday to Saturday down, months above", () => {
  // 2026-12-04 is a Friday: the last column ends on it, and Saturday after it is blank.
  const days = lastDaysTo("2026-12-04", 30)
  const { cells, months } = calendar(days, 5, 2)
  expect(cells).toHaveLength(7)
  expect(cells[5]![4]).toBe(29) // today
  expect(cells[6]![4]).toBeNull() // tomorrow
  expect(cells[0]![4]).toBe(24) // Sunday Nov 29
  expect(cells[0]![0]).toBeNull() // Sunday Nov 1: before the days given (they start on Nov 5)
  expect(cells[6]![0]).toBe(2) // Saturday Nov 7
  // Sundays Nov 1, 8, 15, 22, 29: November from the first column; no other month starts.
  expect(months).toBe("Nov".padEnd(10))
  // a month that starts right after the first column takes the label from it.
  expect(calendar(lastDaysTo("2026-12-04", 30), 3, 1).months.trim()).toBe("Nov")
  expect(calendar(lastDaysTo("2026-12-19", 30), 4, 2).months).toBe("Nov Dec ")
  // October's tail in the first column gives way to November starting in the second.
  expect(calendar(lastDaysTo("2026-12-26", 70), 9, 1).months).toBe(" Nov  Dec")
})

test("heat levels: none, four strengths among the days with work, the busiest always strongest; unknown stays unknown", () => {
  expect(heatLevels([0, 1, 2, 3, 4, null])).toEqual([0, 1, 2, 3, 4, null])
  expect(heatLevels([5, 5, 0])).toEqual([4, 4, 0])
  expect(heatLevels([1, 1, 1, 100])).toEqual([1, 1, 1, 4])
  expect(heatLevels([])).toEqual([])
  expect(shortDate("2026-12-03")).toBe("Dec 3")
})

/** `n` dates ending with `last`, oldest first. */
function lastDaysTo(last: string, n: number): string[] {
  const end = new Date(last + "T12:00:00")
  return Array.from({ length: n }, (_, i) => {
    const d = new Date(end)
    d.setDate(end.getDate() - (n - 1 - i))
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`
  })
}
