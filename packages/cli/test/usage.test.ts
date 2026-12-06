/**
 * Usage per account when a conversation changes account: its record goes along, so its totals keep
 * growing; each account counts what the conversation used while it had it, and shows only the plan
 * limits read while it had it. The session's own row keeps the whole conversation.
 */
import { expect, test } from "bun:test"
import { accountShares, summarizeUsage } from "../../core/src/usage.ts"
import type { SessionInfo, UsageInfo } from "../../core/src/types.ts"

const T0 = 1_700_000_000_000
const MIN = 60_000

function usage(input: number, output: number, extra: Partial<UsageInfo> = {}): UsageInfo {
  return {
    model: "m",
    tokens: { input, output, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
    tokensSource: "reported",
    costUSD: null,
    costSource: "unknown",
    costNote: null,
    limits: null,
    limitsSource: "unknown",
    plan: null,
    updatedAt: T0,
    ...extra,
  }
}

const limits = (used: number) => [{ name: "5h", usedPercent: used, windowMinutes: 300, resetsAt: null }]

function session(
  id: string,
  agent: string,
  accountId: string,
  u: UsageInfo | undefined,
  switches: unknown[] = [],
): SessionInfo {
  return {
    id,
    agent,
    accountId,
    kind: "agent",
    title: id,
    repoPath: "/r",
    meta: { usage: u, switches },
  } as unknown as SessionInfo
}

const tokensOf = (u: UsageInfo | undefined) => (u?.tokens ? [u.tokens.input, u.tokens.output] : null)

test("a conversation moved from one account to another is split at the switch", () => {
  // On codex:a until T0+10m (limits read at T0+5m), then on codex:b. The record b resumed still
  // holds a's last limits reading, so b has no limits of its own until it reads them.
  const atSwitch = usage(100, 10, {
    limits: limits(40),
    limitsSource: "reported",
    limitsAt: T0 + 5 * MIN,
    plan: "plus",
    updatedAt: T0 + 9 * MIN,
  })
  const now = usage(250, 30, {
    limits: limits(40),
    limitsSource: "reported",
    limitsAt: T0 + 5 * MIN,
    plan: "plus",
    updatedAt: T0 + 20 * MIN,
  })
  const s = session("s1", "codex", "codex:b", now, [
    { at: T0 + 10 * MIN, from: "codex:a", to: "codex:b", model: null, effort: null, usage: atSwitch },
  ])

  const shares = accountShares(s)
  expect(shares.map((p) => [p.accountKey, tokensOf(p.usage)])).toEqual([
    ["codex:a", [100, 10]],
    ["codex:b", [150, 20]],
  ])
  expect(shares[0]!.usage!.limits).toEqual(limits(40))
  expect(shares[1]!.usage!.limits).toBeNull()

  const sum = summarizeUsage([s])
  const a = sum.accounts.find((r) => r.key === "codex:a")!
  const b = sum.accounts.find((r) => r.key === "codex:b")!
  expect([a.tokens?.input, a.tokens?.output, a.sessions, a.plan]).toEqual([100, 10, 1, "plus"])
  expect([b.tokens?.input, b.tokens?.output, b.sessions, b.limits]).toEqual([150, 20, 1, null])
  // The session and its provider still show the whole conversation.
  expect(sum.sessions[0]!.tokens?.input).toBe(250)
  expect(sum.sessions[0]!.limits).toBeNull()
  expect(sum.providers[0]!.tokens?.input).toBe(250)
  expect(sum.total.tokens?.input).toBe(250)

  // Once b reads its own limits, they are b's (and the session's).
  const later = summarizeUsage([
    session(
      "s1",
      "codex",
      "codex:b",
      { ...now, limits: limits(7), limitsAt: T0 + 15 * MIN },
      s.meta.switches as unknown[],
    ),
  ])
  expect(later.accounts.find((r) => r.key === "codex:b")!.limits).toEqual(limits(7))
  expect(later.accounts.find((r) => r.key === "codex:a")!.limits).toEqual(limits(40))
  expect(later.sessions[0]!.limits).toEqual(limits(7))
})

test("there and back again: each account's turns and cost add up, and only real moves split", () => {
  const cost = (c: number): Partial<UsageInfo> => ({ costUSD: c, costSource: "estimated" })
  const s = session("s2", "claude", "claude:a", usage(45, 9, cost(4)), [
    { at: T0 + 1 * MIN, from: "claude:a", to: "claude:a", model: "haiku", effort: null }, // a model change: no move
    { at: T0 + 2 * MIN, from: "claude:a", to: "claude:b", model: null, effort: null, usage: usage(10, 2, cost(1)) },
    { at: T0 + 3 * MIN, from: "claude:b", to: "claude:a", model: null, effort: null, usage: usage(30, 6, cost(3)) },
  ])
  const shares = accountShares(s)
  expect(shares.map((p) => [p.accountKey, tokensOf(p.usage), p.usage?.costUSD])).toEqual([
    ["claude:a", [25, 5], 2],
    ["claude:b", [20, 4], 2],
  ])
  const sum = summarizeUsage([s])
  expect(sum.accounts.map((r) => [r.key, r.tokens?.input, r.costUSD, r.sessions])).toEqual([
    ["claude:a", 25, 2, 1],
    ["claude:b", 20, 2, 1],
  ])
})

test("a switch before any turn gives the first account nothing; switches noted without totals don't split", () => {
  const early = session("s3", "claude", "claude:b", usage(8, 1), [
    { at: T0, from: "claude:a", to: "claude:b", model: null, effort: null, usage: null },
  ])
  expect(accountShares(early).map((p) => [p.accountKey, tokensOf(p.usage)])).toEqual([
    ["claude:a", [0, 0]],
    ["claude:b", [8, 1]],
  ])
  const old = session("s4", "claude", "claude:b", usage(8, 1), [
    { at: T0, from: "claude:a", to: "claude:b", model: null, effort: null },
  ])
  expect(accountShares(old).map((p) => [p.accountKey, tokensOf(p.usage)])).toEqual([["claude:b", [8, 1]]])
  // Not yet read since the switch: the new account's share is unknown, not zero.
  const unread = session("s5", "claude", "claude:b", undefined, [
    { at: T0, from: "claude:a", to: "claude:b", model: null, effort: null, usage: usage(5, 1) },
  ])
  const sum = summarizeUsage([unread])
  const b = sum.accounts.find((r) => r.key === "claude:b")!
  expect([b.sessions, b.withTokens, b.tokens]).toEqual([1, 0, null])
  expect(sum.accounts.find((r) => r.key === "claude:a")!.tokens?.input).toBe(5)

  // Back on an account it had before, not yet read: that account's known share is a lower bound.
  const back = session("s6", "claude", "claude:a", undefined, [
    { at: T0, from: "claude:a", to: "claude:b", model: null, effort: null, usage: usage(5, 1) },
    { at: T0 + MIN, from: "claude:b", to: "claude:a", model: null, effort: null, usage: usage(9, 2) },
  ])
  const a = summarizeUsage([back]).accounts.find((r) => r.key === "claude:a")!
  expect([a.tokens?.input, a.withTokens, a.sessions]).toEqual([5, 0, 1])
})
