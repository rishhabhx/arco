/**
 * How a turn's error is read: the plan's limit (limited until it resets), a passing error (tried once
 * more, a little later), or anything else (it needs a person). Each line is an agent's own wording.
 */
import { expect, test } from "bun:test"
import { isLimitError, isTransientError, retryDelayMs } from "../src/records/watch.ts"

test("the plan's limit, in each agent's words, is a limit and not worth retrying", () => {
  for (const [type, message] of [
    ["rate_limit", "You've hit your 5-hour limit · resets 5:40am (Asia/Kolkata)"],
    ["rate_limit", "You've hit your weekly limit"],
    ["rate_limit", "You've reached your usage limit for this plan. It resets in 3 hours."],
    [
      "provider.free-limit",
      "Free usage limit reached. Connect a provider or subscribe to keep going, or switch models.",
    ],
  ]) {
    expect(isLimitError(type!, message!)).toBe(true)
    expect(isTransientError(type!, message!)).toBe(false)
  }
})

test("a per-minute rate limit, an overloaded server or a cut-off response passes", () => {
  for (const [type, message] of [
    [
      "rate_limit",
      "API error (status 429 Too Many Requests): resource-exhausted: Too many requests. Requests per Minute (actual/limit): 22/21.",
    ],
    ["overloaded", "529 Overloaded"],
    ["server_error", "API Error: The response stopped arriving. The response above may be incomplete."],
    ["", "Service temporarily unavailable"],
  ]) {
    expect(isLimitError(type!, message!)).toBe(false)
    expect(isTransientError(type!, message!)).toBe(true)
  }
  for (const [type, message] of [
    ["authentication_failed", "API Error: Invalid API key · Please run /login"],
    ["invalid_request", "prompt is too long"],
    ["model_not_found", "model grok-9 not found"],
  ]) {
    expect(isTransientError(type!, message!)).toBe(false)
  }
})

test("a retry waits as long as the error asks, a minute when it doesn't say, within bounds", () => {
  expect(retryDelayMs("Please try again in 20 seconds.")).toBe(20_000)
  expect(retryDelayMs("retry after 2 minutes")).toBe(120_000)
  expect(retryDelayMs("Too many requests")).toBe(60_000)
  expect(retryDelayMs("try again in 1s")).toBe(10_000)
  expect(retryDelayMs("retry after 30 minutes")).toBe(300_000)
})
