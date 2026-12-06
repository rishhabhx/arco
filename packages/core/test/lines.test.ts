/**
 * agents' record files read a piece (1 MB) at a time: lines and characters cut by a piece are
 * joined, a line still being written waits for the next read, and a budget stops at a line end.
 */
import { afterAll, expect, test } from "bun:test"
import path from "node:path"
import os from "node:os"
import { appendFileSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs"
import { readLines } from "../src/records/lines.ts"

const tmp = mkdtempSync(path.join(os.tmpdir(), "arco-lines-"))
afterAll(() => rmSync(tmp, { recursive: true, force: true }))
const MB = 1 << 20

function read(file: string, from = 0, budget?: number) {
  const lines: [string, number][] = []
  const r = readLines(file, from, statSync(file).size, (l, at) => lines.push([l, at]), budget)
  return { lines, ...r }
}

test("a character and a line cut by a piece come out whole, with where each line starts", () => {
  const file = path.join(tmp, "cut.jsonl")
  // "é" is two bytes: the first is the last byte of the first piece.
  const first = "a".repeat(MB - 1) + "é"
  const long = "b".repeat(2.5 * MB)
  writeFileSync(file, `${first}\n${long}\nshort\n`)
  const r = read(file)
  expect(r.lines.map(([l]) => l)).toEqual([first, long, "short"])
  const firstBytes = Buffer.byteLength(first) + 1
  expect(r.lines.map(([, at]) => at)).toEqual([0, firstBytes, firstBytes + long.length + 1])
  expect(r).toMatchObject({ end: statSync(file).size, more: false })
})

test("a line still being written is read again, whole, once it ends", () => {
  const file = path.join(tmp, "partial.jsonl")
  writeFileSync(file, '{"a":1}\n{"b":')
  const r1 = read(file)
  expect(r1.lines.map(([l]) => l)).toEqual(['{"a":1}'])
  expect(r1.end).toBe(8)
  appendFileSync(file, "2}\n")
  const r2 = read(file, r1.end)
  expect(r2.lines).toEqual([['{"b":2}', 8]])
  expect(r2.end).toBe(statSync(file).size)
})

test("a budget stops at the first line end past it, and the rest follows", () => {
  const file = path.join(tmp, "budget.jsonl")
  const line = "c".repeat(MB / 2)
  writeFileSync(file, Array.from({ length: 6 }, () => line).join("\n") + "\n")
  const seen: string[] = []
  let from = 0
  let calls = 0
  for (;;) {
    calls++
    const r = readLines(file, from, statSync(file).size, (l) => seen.push(l), MB)
    from = r.end
    if (!r.more) break
  }
  expect(seen).toHaveLength(6)
  expect(seen.every((l) => l === line)).toBe(true)
  expect(calls).toBeGreaterThan(1)
  expect(from).toBe(statSync(file).size)
})
