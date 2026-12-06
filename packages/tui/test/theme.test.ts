import { expect, test } from "bun:test"
import type { SessionInfo } from "@arco/core"
import { limitLabel, statusLook } from "../src/ui/theme.ts"

const limited = (meta: Record<string, unknown>) =>
  ({
    status: "waiting",
    attention: "input",
    done: false,
    kind: "task",
    exitCode: null,
    meta: { blocker: "usage limit", ...meta },
  }) as unknown as SessionInfo

test("a limited session says when its limit resets, and when it goes on if arco will resume it", () => {
  const now = Date.now()
  expect(limitLabel(limited({}))).toBe("limited")
  expect(limitLabel(limited({ limitReset: { at: now + 61 * 60_000, source: "message" } }))).toBe(
    "limited · resets in 1h 01m",
  )
  // Resumed a minute after the reset.
  expect(limitLabel(limited({ limitReset: { at: now + 30 * 60_000, source: "reported" }, resumeAtReset: true }))).toBe(
    "limited · resumes in 31m",
  )
  expect(limitLabel(limited({ limitReset: { at: now - 5 * 60_000, source: "message" } }))).toBe("limited · has reset")
  expect(statusLook(limited({}), 0).label).toBe("limited")
  // Other dialogs keep saying what they need.
  expect(statusLook(limited({ blocker: "folder trust" }), 0).label).toBe("needs folder trust")
})
