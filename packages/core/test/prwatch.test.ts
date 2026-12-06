/** watching a pull request: reading gh's view of it, what changed, and the words for agent and user. */
import { expect, test } from "bun:test"
import {
  checkState,
  mergePrNews,
  prNews,
  prNotice,
  prPrompt,
  readPr,
  wakesAgent,
  type PrSnapshot,
} from "../src/coordination/prwatch.ts"

const view = (over: Record<string, unknown> = {}) => ({
  number: 12,
  url: "https://github.com/acme/demo/pull/12",
  state: "OPEN",
  isDraft: false,
  mergeable: "MERGEABLE",
  headRefOid: "aaa",
  statusCheckRollup: [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS" }],
  reviews: [],
  comments: [],
  ...over,
})
const look = (prev: PrSnapshot | null, v: any, lines: any[] = [], me = "me") => {
  const r = readPr(v, lines, me)
  const n = prNews(prev, r.snap, r.feedback)
  return { news: n.news, snap: { ...r.snap, seen: n.seen } as PrSnapshot }
}

test("checks: runs and statuses", () => {
  expect(checkState({ status: "IN_PROGRESS" })).toBe("pending")
  expect(checkState({ status: "COMPLETED", conclusion: "FAILURE" })).toBe("failed")
  expect(checkState({ status: "COMPLETED", conclusion: "SKIPPED" })).toBe("passed")
  expect(checkState({ state: "PENDING" })).toBe("pending")
  expect(checkState({ state: "ERROR" })).toBe("failed")
})

test("the first look only records: old failures and comments wake nobody", () => {
  const first = look(
    null,
    view({
      statusCheckRollup: [{ name: "test", status: "COMPLETED", conclusion: "FAILURE" }],
      comments: [{ id: "c1", author: { login: "bob" }, body: "old" }],
    }),
  )
  expect(first.news).toEqual([])
  expect(first.snap.seen).toEqual(["comment:c1"])
})

test("a check that fails, then all passing, a conflict, and new feedback from others", () => {
  const a = look(
    null,
    view({
      statusCheckRollup: [
        { name: "test", status: "IN_PROGRESS" },
        { name: "lint", status: "COMPLETED", conclusion: "SUCCESS" },
      ],
    }),
  ).snap
  const b = look(
    a,
    view({
      statusCheckRollup: [
        { name: "test", status: "COMPLETED", conclusion: "FAILURE" },
        { name: "lint", status: "COMPLETED", conclusion: "SUCCESS" },
      ],
    }),
  )
  expect(b.news).toEqual([{ type: "checks_failed", names: ["test"] }])
  // still failing: no news again.
  expect(
    look(b.snap, view({ statusCheckRollup: [{ name: "test", status: "COMPLETED", conclusion: "FAILURE" }] })).news,
  ).toEqual([])
  const c = look(
    b.snap,
    view({ headRefOid: "bbb", statusCheckRollup: [{ name: "test", status: "COMPLETED", conclusion: "SUCCESS" }] }),
  )
  expect(c.news).toEqual([{ type: "checks_passed" }])
  const d = look(
    c.snap,
    view({
      mergeable: "CONFLICTING",
      reviews: [
        { id: "r1", author: { login: "alice" }, state: "CHANGES_REQUESTED", body: "rename it" },
        { id: "r2", author: { login: "carol" }, state: "APPROVED", body: "" },
        { id: "r3", author: { login: "me" }, state: "COMMENTED", body: "my own" },
      ],
      comments: [{ id: "c2", author: { login: "me" }, body: "the agent's own reply" }],
    }),
    [{ id: 7, user: { login: "bot[bot]" }, body: "nit: typo", path: "src/a.ts", line: 4, html_url: "u" }],
  )
  expect(d.news.map((n) => n.type)).toEqual(["conflict", "feedback"])
  const fb = d.news.find((n) => n.type === "feedback") as any
  // others' words only: not an empty approval, not the user's (and so the agent's) own.
  expect(fb.items.map((f: any) => f.id)).toEqual(["review:r1", "line:7"])
  expect(d.news.every(wakesAgent)).toBe(true)
  // seen once: not news the next time.
  expect(
    look(
      d.snap,
      view({
        mergeable: "CONFLICTING",
        reviews: [{ id: "r1", author: { login: "alice" }, state: "CHANGES_REQUESTED", body: "rename it" }],
      }),
    ).news,
  ).toEqual([])
})

test("merged and closed end it", () => {
  const a = look(null, view()).snap
  expect(look(a, view({ state: "MERGED" })).news).toEqual([{ type: "merged" }])
  expect(look(a, view({ state: "CLOSED" })).news).toEqual([{ type: "closed" }])
  expect(wakesAgent({ type: "merged" })).toBe(false)
  expect(wakesAgent({ type: "checks_passed" })).toBe(false)
})

test("the words for the agent and for the user", () => {
  const pr = { number: 12, url: "https://github.com/acme/demo/pull/12" }
  const news = [
    { type: "checks_failed", names: ["test", "build"] },
    {
      type: "feedback",
      items: [
        { id: "review:1", author: "alice", kind: "review", state: "CHANGES_REQUESTED", body: "rename it" },
        { id: "line:2", author: "bot", kind: "line", where: "a.ts:4", body: "typo" },
      ],
    },
  ] as any
  const prompt = prPrompt(pr, news)
  expect(prompt).toContain("Your pull request #12 (https://github.com/acme/demo/pull/12) has news:")
  expect(prompt).toContain("2 checks failed: test, build")
  expect(prompt).toContain("review from alice (changes requested): rename it")
  expect(prompt).toContain("comment from bot on a.ts:4: typo")
  expect(prompt).toContain("say so instead of changing the code")
  expect(prNotice(pr, news)).toBe("PR #12: 2 checks failed, 2 new comments from alice, bot")
  expect(prNotice(pr, [{ type: "checks_passed" }])).toBe("PR #12: checks passed")
})

test("news the agent hasn't been given yet is kept when more comes", () => {
  const alice = {
    id: "review:1",
    author: "alice",
    kind: "review",
    state: "CHANGES_REQUESTED",
    body: "rename it",
  } as const
  const bot = { id: "line:2", author: "bot", kind: "line", where: "a.ts:4", body: "typo" } as const
  const held = [
    { type: "checks_failed", names: ["test"] },
    { type: "feedback", items: [bot] },
  ] as any
  // a later look: a review, and the checks passed since.
  expect(mergePrNews(held, [{ type: "checks_passed" }, { type: "feedback", items: [alice] }] as any)).toEqual([
    { type: "feedback", items: [bot, alice] },
  ])
  // checks that fail again replace the earlier ones; a comment seen twice is said once.
  expect(
    mergePrNews(held, [
      { type: "checks_failed", names: ["build"] },
      { type: "feedback", items: [bot] },
      { type: "conflict" },
    ] as any),
  ).toEqual([{ type: "checks_failed", names: ["build"] }, { type: "conflict" }, { type: "feedback", items: [bot] }])
  expect(mergePrNews([], [{ type: "checks_passed" }] as any)).toEqual([])
})
