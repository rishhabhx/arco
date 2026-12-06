/** when a usage limit resets, read from an agent's records or its limit message. */
import { expect, test } from "bun:test"
import { resetFromLimits, resetFromText } from "../src/accounts/limits.ts"

const at = (iso: string) => Date.parse(iso)

test("a clock time in a named zone: the next one after the message", () => {
  const msg = "You've hit your 5-hour limit · resets 5:40am (Asia/Calcutta)"
  // 01:30 in Kolkata: later that morning.
  expect(resetFromText(msg, at("2026-12-05T20:00:00Z"))).toEqual({ at: at("2026-12-06T00:10:00Z"), source: "message" })
  // 06:30 there: the next morning.
  expect(resetFromText(msg, at("2026-12-06T01:00:00Z"))?.at).toBe(at("2026-12-07T00:10:00Z"))
})

test("a zone's daylight saving is followed", () => {
  const msg = "Claude usage limit reached. Your limit will reset at 5pm (America/New_York)."
  expect(resetFromText(msg, at("2026-07-01T12:00:00Z"))?.at).toBe(at("2026-07-01T21:00:00Z"))
  expect(resetFromText(msg, at("2026-12-01T12:00:00Z"))?.at).toBe(at("2026-12-01T22:00:00Z"))
})

test("in so long, from when it was said", () => {
  const ref = at("2026-12-05T10:00:00Z")
  const codex = "You've hit your usage limit. Upgrade to Pro or try again in 2 hours 3 minutes."
  expect(resetFromText(codex, ref)).toEqual({ at: ref + (2 * 60 + 3) * 60_000, source: "message" })
  expect(resetFromText("try again in 4 days 1 hour", ref)?.at).toBe(ref + 97 * 3_600_000)
  expect(resetFromText("limit reached; resets in 2h 13m", ref)?.at).toBe(ref + (2 * 60 + 13) * 60_000)
})

test("an epoch after the message, as older Claude Code gave it", () => {
  expect(resetFromText("Claude AI usage limit reached|1796500000", at("2026-12-05T10:00:00Z"))?.at).toBe(
    1796500000 * 1000,
  )
  // one already past says nothing about the next reset.
  expect(resetFromText("Claude AI usage limit reached|1700000000", at("2026-12-05T10:00:00Z"))).toBeNull()
})

test("local clock times, with or without a date", () => {
  const ref = new Date(2026, 11, 5, 10, 0).getTime()
  expect(resetFromText("You've hit your usage limit. Try again at 5:40 PM.", ref)?.at).toBe(
    new Date(2026, 11, 5, 17, 40).getTime(),
  )
  expect(resetFromText("try again at 9:15 AM", ref)?.at).toBe(new Date(2026, 11, 6, 9, 15).getTime())
  expect(resetFromText("try again at Sep 15th, 2027 8:00 PM", ref)?.at).toBe(new Date(2027, 8, 15, 20, 0).getTime())
  expect(resetFromText("You've hit your weekly limit · resets Dec 9, 5am", ref)?.at).toBe(
    new Date(2026, 11, 9, 5, 0).getTime(),
  )
  expect(resetFromText("resets at 17:00", ref)?.at).toBe(new Date(2026, 11, 5, 17, 0).getTime())
})

test("a weekday: the next one", () => {
  // 2026-12-05 is a Saturday.
  expect(resetFromText("resets Mon 9:00am (UTC)", at("2026-12-05T12:00:00Z"))?.at).toBe(at("2026-12-07T09:00:00Z"))
})

test("messages as the agents word them", () => {
  // Claude Code, through its StopFailure hook.
  const claude =
    "You've hit your 5-hour limit · resets 11:10pm (Asia/Kolkata) (error type rate_limit, HTTP 429, request req_x)"
  expect(resetFromText(claude, at("2026-12-05T12:00:00Z"))?.at).toBe(at("2026-12-05T17:40:00Z"))
  // Codex, a link before the time.
  const codex =
    "You've hit your usage limit. Upgrade to Pro (https://openai.com/chatgpt/pricing), visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at Oct 6th, 2026 5:36 PM."
  expect(resetFromText(codex, new Date(2026, 9, 5, 12, 0).getTime())?.at).toBe(new Date(2026, 9, 6, 17, 36).getTime())
  // OpenCode's free tier names no reset, and neither does a weekly limit without one.
  expect(
    resetFromText(
      "usage limit reached. Connect a provider or subscribe to keep going, or switch models.",
      at("2026-12-05T12:00:00Z"),
    ),
  ).toBeNull()
  expect(resetFromText("You've hit your weekly limit", at("2026-12-05T12:00:00Z"))).toBeNull()
})

test("no reset time is made up", () => {
  const ref = at("2026-12-05T10:00:00Z")
  for (const msg of [
    "You've hit your limit.",
    "Free limit reached",
    "used today's free messages",
    "resets 5",
    "limit 20 of 50",
    "resets 13pm",
    "",
  ]) {
    expect(resetFromText(msg, ref)).toBeNull()
  }
})

test("from the records: when every used-up window has reset", () => {
  const now = at("2026-12-05T10:00:00Z")
  const hour = 3_600_000
  expect(
    resetFromLimits(
      [
        { name: "5h", usedPercent: 100, windowMinutes: 300, resetsAt: now + hour },
        { name: "weekly", usedPercent: 40, windowMinutes: 10080, resetsAt: now + 90 * hour },
      ],
      now,
    ),
  ).toEqual({
    at: now + hour,
    source: "reported",
  })
  expect(
    resetFromLimits(
      [
        { name: "5h", usedPercent: 100, windowMinutes: 300, resetsAt: now + hour },
        { name: "weekly", usedPercent: 100, windowMinutes: 10080, resetsAt: now + 90 * hour },
      ],
      now,
    )?.at,
  ).toBe(now + 90 * hour)
  expect(resetFromLimits([{ name: "5h", usedPercent: 80, windowMinutes: 300, resetsAt: now + hour }], now)).toBeNull()
  expect(resetFromLimits([{ name: "5h", usedPercent: 100, windowMinutes: 300, resetsAt: now - hour }], now)).toBeNull()
  expect(resetFromLimits(null, now)).toBeNull()
})
