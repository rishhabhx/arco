/** when a schedule is due: intervals, daily and weekly times, local time; and what's wrong with one. */
import { expect, test } from "bun:test"
import { checkSchedule, dueAfter, parseEvery } from "../src/coordination/schedules.ts"

test("how often, as people write it", () => {
  expect(parseEvery("30m")).toEqual({ kind: "interval", ms: 30 * 60_000 })
  expect(parseEvery("6 hours")).toEqual({ kind: "interval", ms: 6 * 3_600_000 })
  expect(parseEvery("2d")).toEqual({ kind: "interval", ms: 2 * 86_400_000 })
  expect(parseEvery("day 03:00")).toEqual({ kind: "daily", hour: 3, minute: 0 })
  expect(parseEvery("week monday 09:30")).toEqual({ kind: "weekly", weekday: 1, hour: 9, minute: 30 })
  for (const bad of ["1m", "4m", "sometimes", "day 25:00", "week funday 09:00", ""]) expect(parseEvery(bad)).toBeNull()
})

test("the next time after the last run, in local time", () => {
  const at = (y: number, m: number, d: number, h: number, mi: number) => new Date(y, m, d, h, mi).getTime()
  // 2026-12-05 is a Saturday.
  expect(dueAfter({ kind: "interval", ms: 3_600_000 }, at(2026, 11, 5, 10, 0))).toBe(at(2026, 11, 5, 11, 0))
  expect(dueAfter({ kind: "daily", hour: 3, minute: 0 }, at(2026, 11, 5, 10, 0))).toBe(at(2026, 11, 6, 3, 0))
  expect(dueAfter({ kind: "daily", hour: 23, minute: 0 }, at(2026, 11, 5, 10, 0))).toBe(at(2026, 11, 5, 23, 0))
  expect(dueAfter({ kind: "weekly", weekday: 1, hour: 9, minute: 0 }, at(2026, 11, 5, 10, 0))).toBe(
    at(2026, 11, 7, 9, 0),
  )
  // right at the time, it's the next one.
  expect(dueAfter({ kind: "daily", hour: 3, minute: 0 }, at(2026, 11, 6, 3, 0))).toBe(at(2026, 11, 7, 3, 0))
})

test("a schedule is checked before it can run", () => {
  expect(checkSchedule({ name: "deps", every: "day 03:00", prompt: "update" }, [])).toBeNull()
  expect(checkSchedule({ name: "nightly", every: "day 02:00", pipeline: "ship", task: "x" }, ["ship"])).toBeNull()
  expect(checkSchedule({ name: "bad name!", every: "1h", prompt: "x" }, [])).toContain("name")
  expect(checkSchedule({ name: "x", every: "2m", prompt: "x" }, [])).toContain("every")
  expect(checkSchedule({ name: "x", every: "1h" }, [])).toContain("give a prompt")
  expect(checkSchedule({ name: "x", every: "1h", pipeline: "nope", task: "t" }, ["ship"])).toContain("no pipeline nope")
})

test("a model's naming reply is checked before it's used", async () => {
  const { parseNaming, namingPrompt } = await import("../src/coordination/naming.ts")
  expect(parseNaming('{"title": "Fix the flaky login test", "branch": "fix/flaky-login-test"}')).toEqual({
    title: "Fix the flaky login test",
    branch: "fix/flaky-login-test",
  })
  expect(parseNaming('Sure! {"title":"Add pagination","branch":"feat/pagination"}')).toEqual({
    title: "Add pagination",
    branch: "feat/pagination",
  })
  for (const bad of [
    '{"title": "x", "branch": "has space"}',
    '{"title": "x", "branch": "a..b"}',
    '{"title": "", "branch": "ok"}',
    '{"title": "x", "branch": "feat/x.lock"}',
    "no json",
  ])
    expect(parseNaming(bad)).toBeNull()
  expect(namingPrompt("task", "feat/<x> or fix/<x>")).toContain("conventions: feat/<x> or fix/<x>")
})
