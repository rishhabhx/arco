import { expect, test } from "bun:test"
import { fit, limitRows, meter, right, runs, sparkCells, untilText } from "./meters.ts"
import { C } from "./theme.ts"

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
  // One span per colour run.
  expect(runs(cells).map((r) => r.ch)).toEqual([" ", "▁", "▁▄█"])
})

test("columns: text is padded or cut to its width, numbers sit on the right", () => {
  expect(fit("claude", 8)).toBe("claude  ")
  expect(fit("antigravity", 8)).toBe("antigra…")
  expect(right("1.2k", 7)).toBe("   1.2k")
  expect(right("12345678", 7)).toHaveLength(7)
})
