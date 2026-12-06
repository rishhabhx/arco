/**
 * the arco code screen's pixel field: it stays the size it was made, keeps some pixels lit and most dark, a shuffle
 * slides a band of rows sideways with nothing lost, and it draws in its own colours. and the start screen's line
 * about accounts.
 */
import { expect, test } from "bun:test"
import { createField, FIELD_COLORS, fieldPixels, seeded, shuffleBand, stepField } from "../src/ui/field.ts"
import { accountsLine } from "../src/ui/accounts.ts"

test("the field keeps its size, and lights some pixels but leaves most dark", () => {
  const f = createField(80, 40)
  const rng = seeded(7)
  for (let i = 0; i < 60; i++) stepField(f, rng)
  const px = fieldPixels(f)
  expect(px.length).toBe(40)
  expect(px.every((row) => row.length === 80)).toBe(true)
  const lit = px.flat().filter(Boolean).length
  expect(lit).toBeGreaterThan(80)
  expect(lit).toBeLessThan(80 * 40 * 0.6)
  const colors = new Set(px.flat().filter(Boolean))
  expect([...colors].some((c) => FIELD_COLORS.includes(c!))).toBe(true)
  expect(f.frame).toBe(60)
})

test("a shuffle slides a band of rows sideways, wrapping, and nothing else", () => {
  const f = createField(12, 6)
  for (let i = 0; i < f.level.length; i++) f.level[i] = i % 4
  const before = Uint8Array.from(f.level)
  const { y, rows, by } = shuffleBand(f, seeded(3))
  expect(rows).toBeGreaterThanOrEqual(1)
  expect(Math.abs(by)).toBeGreaterThanOrEqual(2)
  for (let r = 0; r < f.h; r++) {
    const row = [...f.level.slice(r * f.w, (r + 1) * f.w)]
    const was = [...before.slice(r * f.w, (r + 1) * f.w)]
    if (r < y || r >= y + rows) expect(row).toEqual(was)
    else {
      // the same pixels, moved by `by` with wrap-around.
      expect([...row].sort()).toEqual([...was].sort())
      expect(row.map((_, x) => was[(((x - by) % f.w) + f.w) % f.w])).toEqual(row)
    }
  }
})

test("an empty field (a terminal of no size) steps without failing", () => {
  const f = createField(0, 0)
  expect(() => stepField(f, seeded(1))).not.toThrow()
  expect(fieldPixels(f)).toEqual([])
})

test("the boot's accounts line counts each provider's logins", () => {
  expect(accountsLine([])).toBe("no accounts yet")
  expect(accountsLine([{ provider: "claude" }, { provider: "codex" }, { provider: "claude" }])).toBe(
    "3 accounts · claude ×2 · codex",
  )
})
