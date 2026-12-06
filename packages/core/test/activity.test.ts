/**
 * Activity over time, from the records the agents keep: prompts, finished turns and tokens per
 * day (a streamed message counted once, cache reads left out, Codex totals turned into per-day
 * amounts), tokens per model by kind, read incrementally (again when the window widens), mapped to projects (worktrees beside a repo count as the repo),
 * a year's history (active days, streaks, conversations),
 * plus reviews, verdicts and merges from arco's events. Antigravity's conversations are placed by the
 * folder in their store. OpenCode's days are unknown, not zero. A conversation carried to another
 * account counts each turn once, for the account that took it.
 */
import { afterAll, expect, test } from "bun:test"
import path from "node:path"
import os from "node:os"
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import {
  ActivityScanner,
  buildActivity,
  buildHistory,
  dayKey,
  lastDays,
  type RecordActivity,
} from "../src/records/activity.ts"
import type { SessionInfo } from "../src/types.ts"
import { recordKey } from "../src/accounts/accounts.ts"
import { agyAsk, agyReply, writeAgyConversation } from "./support/agy-records.ts"

const tmp = mkdtempSync(path.join(os.tmpdir(), "arco-activity-"))
afterAll(() => rmSync(tmp, { recursive: true, force: true }))

const now = Date.now()
const DAY = 86_400_000
const iso = (ms: number) => new Date(ms).toISOString()
const product = path.join(tmp, "product")

// Claude: two prompts yesterday, one finished turn, a message streamed twice (counted once).
const claudeDir = path.join(tmp, "claude")
const transcript = path.join(claudeDir, "projects", "p", "s1.jsonl")
mkdirSync(path.dirname(transcript), { recursive: true })
const yesterday = now - DAY
const claudeLines = [
  {
    type: "user",
    sessionId: "c-1",
    cwd: path.join(tmp, "product.arco", "fix-login"),
    timestamp: iso(yesterday),
    message: { content: "fix the login" },
  },
  {
    type: "assistant",
    timestamp: iso(yesterday + 1000),
    message: {
      id: "m1",
      model: "claude-opus-5-5",
      usage: { input_tokens: 100, cache_creation_input_tokens: 50, cache_read_input_tokens: 9999, output_tokens: 10 },
    },
  },
  {
    type: "assistant",
    timestamp: iso(yesterday + 2000),
    message: {
      id: "m1",
      model: "claude-opus-5-5",
      usage: { input_tokens: 100, cache_creation_input_tokens: 50, cache_read_input_tokens: 9999, output_tokens: 40 },
    },
  },
  {
    type: "user",
    timestamp: iso(yesterday + 3000),
    message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
  },
  { type: "system", subtype: "turn_duration", timestamp: iso(yesterday + 4000) },
  { type: "user", timestamp: iso(yesterday + 5000), message: { content: "and the logout" } },
]
writeFileSync(transcript, claudeLines.map((l) => JSON.stringify(l)).join("\n") + "\n")

// Codex: running totals across two days; cached input is inside input_tokens.
const codexDir = path.join(tmp, "codex")
const d = new Date(now)
const rollout = path.join(
  codexDir,
  "sessions",
  String(d.getFullYear()),
  String(d.getMonth() + 1).padStart(2, "0"),
  String(d.getDate()).padStart(2, "0"),
  "rollout-x.jsonl",
)
mkdirSync(path.dirname(rollout), { recursive: true })
const tokenCount = (ts: number, input: number, cached: number, output: number) => ({
  type: "event_msg",
  timestamp: iso(ts),
  payload: {
    type: "token_count",
    info: { total_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output } },
  },
})
const codexLines = [
  { type: "session_meta", timestamp: iso(yesterday), payload: { id: "x-1", cwd: path.join(product, "backend") } },
  { type: "event_msg", timestamp: iso(yesterday), payload: { type: "task_started" } },
  {
    type: "turn_context",
    timestamp: iso(yesterday),
    payload: { cwd: path.join(product, "backend"), model: "gpt-6-luna" },
  },
  tokenCount(yesterday + 1000, 1000, 400, 100), // 700 fresh
  { type: "event_msg", timestamp: iso(yesterday + 2000), payload: { type: "task_complete" } },
]
writeFileSync(rollout, codexLines.map((l) => JSON.stringify(l)).join("\n") + "\n")

const roots = [
  { provider: "claude" as const, accountId: "claude:default", dir: claudeDir },
  { provider: "codex" as const, accountId: "codex:default", dir: codexDir },
]
const scanner = new ActivityScanner()

const session = (over: Partial<SessionInfo>): SessionInfo => ({
  id: "s",
  title: "t",
  kind: "task",
  agent: "claude",
  accountId: null,
  repoPath: null,
  worktreePath: tmp,
  branch: null,
  baseRef: null,
  status: "waiting",
  attention: null,
  done: false,
  agentSessionId: null,
  pid: null,
  exitCode: null,
  prompt: null,
  parentId: null,
  createdAt: now,
  updatedAt: now,
  lastActivityAt: now,
  attached: 0,
  cols: 80,
  rows: 24,
  meta: {},
  ...over,
})

test("prompts, turns and tokens per day from Claude and Codex records", async () => {
  const records = await scanner.scan(roots, 14, now)
  const claude = records.find((r) => r.agent === "claude")!
  const codex = records.find((r) => r.agent === "codex")!
  const y = dayKey(yesterday)
  // Typed prompts only (a tool result isn't one); the streamed message counts once, without cache reads.
  expect(claude.days.get(y)).toEqual({ prompts: 2, turns: 1, tokens: 100 + 50 + 40 })
  expect(codex.days.get(y)).toEqual({ prompts: 1, turns: 1, tokens: 700 })
  expect(codex.nativeId).toBe("x-1")
  // Per model, by kind: Claude reports cache writes, this Codex doesn't (unknown, not zero).
  expect(claude.models.get("claude-opus-5-5")!.get(y)).toEqual({
    total: 190,
    input: 100,
    output: 40,
    cacheRead: 9999,
    cacheWrite: 50,
  })
  expect(codex.models.get("gpt-6-luna")!.get(y)).toEqual({
    total: 700,
    input: 600,
    output: 100,
    cacheRead: 400,
    cacheWrite: null,
  })

  // Appended lines are read on the next scan; a running total becomes today's amount.
  appendFileSync(
    rollout,
    JSON.stringify({ type: "event_msg", timestamp: iso(now), payload: { type: "task_started" } }) + "\n",
  )
  appendFileSync(rollout, JSON.stringify(tokenCount(now, 3000, 1400, 300)) + "\n") // 1900 fresh in all: 1200 today
  const again = await scanner.scan(roots, 14, now)
  const today = again.find((r) => r.agent === "codex")!.days.get(dayKey(now))!
  expect(today.prompts).toBe(1)
  expect(today.tokens).toBe(1200)
})

test("the report: agents, accounts, projects (worktrees count as their repo), reviews; OpenCode's days unknown", async () => {
  const records = await scanner.scan(roots, 14, now)
  const days = lastDays(14, now)
  const iy = days.indexOf(dayKey(yesterday))
  const report = buildActivity({
    days: 14,
    now,
    records,
    sessions: [
      session({ id: "o1", agent: "opencode", accountId: "opencode:default", lastActivityAt: now }),
      session({
        id: "w1",
        agent: "codex",
        status: "working",
        repoPath: path.join(product, "backend"),
        worktreePath: path.join(product, "backend.arco", "x"),
      }),
    ],
    events: [
      { sessionId: "a", ts: yesterday, type: "review_requested" },
      { sessionId: "r", ts: yesterday, type: "review_ready", verdict: "changes_requested" },
      { sessionId: "r2", ts: now, type: "review_ready", verdict: "approve" },
      { sessionId: "a", ts: now, type: "merge", status: "merged" },
      { sessionId: "a", ts: now, type: "merge", status: "conflict" },
    ],
    projects: [{ id: "p1", name: "product", path: product, createdAt: now, openedAt: null }],
    accounts: [
      { id: "claude:default", provider: "claude", label: "default" },
      { id: "codex:default", provider: "codex", label: "default" },
    ],
  })
  expect(report.days).toHaveLength(14)
  expect(report.days[13]).toBe(dayKey(now))
  const claude = report.byAgent.find((s) => s.agent === "claude")!
  expect(claude.prompts[iy]).toBe(2)
  const opencode = report.byAgent.find((s) => s.agent === "opencode")!
  expect(opencode.prompts.every((v) => v === null)).toBe(true)
  expect(report.notes.join(" ")).toContain("OpenCode")
  expect(report.byAccount.map((a) => a.label).sort()).toEqual(["claude:default", "codex:default"])
  // The Claude transcript ran in product.arco/fix-login (a worktree beside product), the Codex one in product/backend.
  const p = report.byProject.find((x) => x.projectId === "p1")!
  expect(p.prompts[iy]).toBe(3)
  expect(p.live.working).toBe(1)
  expect(report.reviews.requested[iy]).toBe(1)
  expect(report.reviews.changesRequested[iy]).toBe(1)
  expect(report.reviews.approved[13]).toBe(1)
  expect(report.reviews.merges[13]).toBe(1) // a merge that stopped at a conflict doesn't count
  // Models, most tokens first: Codex's running totals add up to 1900 fresh tokens over two days.
  expect(report.byModel.map((m) => [m.agent, m.model])).toEqual([
    ["codex", "gpt-6-luna"],
    ["claude", "claude-opus-5-5"],
  ])
  const luna = report.byModel[0]!
  expect([luna.tokens[iy], luna.tokens[13]]).toEqual([700, 1200])
  expect([luna.input, luna.output, luna.cacheRead, luna.cacheWrite]).toEqual([1600, 300, 1400, null])
  const opus = report.byModel[1]!
  expect([opus.input, opus.output, opus.cacheRead, opus.cacheWrite]).toEqual([100, 40, 9999, 50])
})

test("a wider window reads the records again for the days it adds", async () => {
  const fresh = new ActivityScanner()
  const today = await fresh.scan(roots, 1, now)
  expect(today.find((r) => r.agent === "claude")?.days.get(dayKey(yesterday))).toBeUndefined()
  const wider = await fresh.scan(roots, 14, now)
  expect(wider.find((r) => r.agent === "claude")!.days.get(dayKey(yesterday))).toEqual({
    prompts: 2,
    turns: 1,
    tokens: 190,
  })
})

test("a conversation carried to another account counts each turn once, for the account that took it", async () => {
  const at = (account: string, ...rel: string[]) => path.join(tmp, "carry", account, ...rel)
  const put = (file: string, text: string) => {
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, text)
  }
  const jsonl = (lines: object[]) => lines.map((l) => JSON.stringify(l) + "\n").join("")
  const turn = (n: number, ts: number) =>
    jsonl([
      { type: "user", sessionId: "c-2", cwd: product, timestamp: iso(ts), message: { content: `prompt ${n}` } },
      {
        type: "assistant",
        timestamp: iso(ts + 1000),
        message: { id: `m-${n}`, model: "claude-opus-5-5", usage: { input_tokens: 10 * n, output_tokens: n } },
      },
      { type: "system", subtype: "turn_duration", timestamp: iso(ts + 2000) },
    ])
  // Turn 1 on account a; the record carried to b, where turn 2 is taken.
  const claudeRel = ["projects", "p", "c-2.jsonl"]
  put(at("a", "claude", ...claudeRel), turn(1, yesterday))
  put(at("b", "claude", ...claudeRel), turn(1, yesterday) + turn(2, yesterday + 10_000))
  // Codex keeps running totals: the carried total is where b's own turns start counting from.
  const codexRel = path.relative(codexDir, rollout).split(path.sep)
  const codexFirst = jsonl(codexLines)
  put(at("a", "codex", ...codexRel), codexFirst)
  const codexSecond = jsonl([
    { type: "event_msg", timestamp: iso(yesterday + 20_000), payload: { type: "task_started" } },
    tokenCount(yesterday + 21_000, 1500, 400, 150), // 500 + 50 more, none cached
    { type: "event_msg", timestamp: iso(yesterday + 22_000), payload: { type: "task_complete" } },
  ])
  put(at("b", "codex", ...codexRel), codexFirst + codexSecond)

  const carried = new Map<string, [number, number][]>([
    [recordKey(at("b", "claude", ...claudeRel)), [[0, Buffer.byteLength(turn(1, yesterday))]]],
    [recordKey(at("b", "codex", ...codexRel)), [[0, Buffer.byteLength(codexFirst)]]],
  ])
  const records = await new ActivityScanner().scan(
    [
      { provider: "claude", accountId: "claude:a", dir: at("a", "claude") },
      { provider: "claude", accountId: "claude:b", dir: at("b", "claude") },
      { provider: "codex", accountId: "codex:a", dir: at("a", "codex") },
      { provider: "codex", accountId: "codex:b", dir: at("b", "codex") },
    ],
    14,
    now,
    carried,
  )
  const day = (account: string) => records.find((r) => r.accountId === account)!.days.get(dayKey(yesterday))
  expect(day("claude:a")).toEqual({ prompts: 1, turns: 1, tokens: 11 })
  expect(day("claude:b")).toEqual({ prompts: 1, turns: 1, tokens: 22 })
  expect(day("codex:a")).toEqual({ prompts: 1, turns: 1, tokens: 700 })
  expect(day("codex:b")).toEqual({ prompts: 1, turns: 1, tokens: 550 })
})

test("Antigravity: prompts, finished turns and tokens per day, placed by the folder in its store", async () => {
  const home = path.join(tmp, "gemini", "antigravity-cli")
  writeAgyConversation(home, "agy-1", path.join(product, "web"), [
    agyAsk("make the page", iso(yesterday)),
    agyReply(iso(yesterday + 1000), { input: 1000, cacheRead: 5000, output: 20 }, ["write_file"]),
    agyReply(iso(yesterday + 2000), { input: 200, cacheRead: 800, output: 14 }),
    // Not typed by the user: no prompt.
    agyAsk("a sub-agent's report", iso(now - 4000), "SYSTEM"),
    agyAsk("now the footer", iso(now - 3000)),
    agyReply(iso(now - 2000), { input: 300, cacheRead: 0, output: 30 }),
  ])
  const records = await new ActivityScanner().scan(
    [{ provider: "antigravity", accountId: "antigravity:default", dir: home }],
    14,
    now,
  )
  const agy = records.find((r) => r.agent === "antigravity")!
  expect(agy.nativeId).toBe("agy-1")
  expect(path.resolve(agy.cwd!).toLowerCase()).toBe(path.resolve(product, "web").toLowerCase())
  // A reply that calls no tool ends a turn; tokens leave out cache reads, as for the others.
  expect(agy.days.get(dayKey(yesterday))).toEqual({ prompts: 1, turns: 1, tokens: 1000 + 20 + 200 + 14 })
  expect(agy.days.get(dayKey(now))).toEqual({ prompts: 1, turns: 1, tokens: 330 })

  const days = lastDays(14, now)
  const report = buildActivity({
    days: 14,
    now,
    records,
    sessions: [],
    events: [],
    projects: [{ id: "p1", name: "product", path: product, createdAt: now, openedAt: null }],
    accounts: [{ id: "antigravity:default", provider: "antigravity", label: "default" }],
  })
  const series = report.byAgent.find((s) => s.agent === "antigravity")!
  expect(series.prompts[days.indexOf(dayKey(yesterday))]).toBe(1)
  expect(series.prompts[13]).toBe(1)
  // Its days are known, so no note calls them unknown.
  expect(report.notes.join(" ")).not.toContain("Antigravity")
  expect(report.byProject.find((x) => x.projectId === "p1")!.prompts[13]).toBe(1)
  // Its model and kinds: agy reports cache reads but not writes.
  expect(report.byModel).toHaveLength(1)
  const m = report.byModel[0]!
  expect([m.agent, m.model, m.input, m.output, m.cacheRead, m.cacheWrite]).toEqual([
    "antigravity",
    "gemini-4-hydrogen-low",
    1500,
    64,
    5800,
    null,
  ])
})

test("history: active days, streaks and conversations; a record without work in a window adds nothing to it", () => {
  const at = new Date(2026, 11, 4, 12).getTime()
  const d = lastDays(10, at)
  const record = (file: string, work: Record<string, number>): RecordActivity => ({
    file,
    agent: "claude",
    accountId: "claude:default",
    nativeId: null,
    cwd: null,
    days: new Map(Object.entries(work).map(([day, n]) => [day, { prompts: n, turns: n, tokens: n * 10 }])),
    models: new Map(),
  })
  // Work on days 1-3 (three in a row), 6 and 8; none yet today (day 9). An old record has work
  // only before the window.
  const records = [
    record("a", { [d[1]!]: 2, [d[2]!]: 1, [d[3]!]: 4, [d[8]!]: 1 }),
    record("b", { [d[6]!]: 3 }),
    record("old", { "2026-01-02": 9 }),
  ]
  const h = buildHistory({ records, days: 10, now: at })
  expect(h.days).toEqual(d)
  expect(h.prompts).toEqual([0, 2, 1, 4, 0, 0, 3, 0, 1, 0])
  expect(h.tokens[3]).toBe(40)
  expect([h.first, h.activeDays, h.longestStreak, h.currentStreak, h.conversations]).toEqual([d[1]!, 5, 3, 1, 2])
  // Today's work extends the streak; a day without work ends it.
  expect(buildHistory({ records: [...records, record("c", { [d[9]!]: 1 })], days: 10, now: at }).currentStreak).toBe(2)
  expect(buildHistory({ records: [record("d", { [d[7]!]: 1 })], days: 10, now: at }).currentStreak).toBe(0)
  expect(buildHistory({ records: [], days: 10, now: at })).toMatchObject({
    first: null,
    activeDays: 0,
    longestStreak: 0,
    currentStreak: 0,
    conversations: 0,
  })
  // The last three days: only "a" (day 8) has work there; "b" and "old" add no line at zero.
  const recent = buildActivity({ days: 3, now: at, records, sessions: [], events: [], projects: [], accounts: [] })
  expect(recent.byAgent.map((a) => [a.agent, a.prompts])).toEqual([["claude", [0, 1, 0]]])
  expect(recent.byAccount).toHaveLength(1)
})

test("a record the agent deletes stays in the history: kept in arco's home, merged across processes, dropped when too old", async () => {
  // Claude Code deletes transcripts after 30 days; what arco read of one keeps counting.
  const home = path.join(tmp, "kept")
  const historyFile = path.join(home, "activity-history-v1.json")
  const dir = path.join(home, "claude")
  const file = path.join(dir, "projects", "p", "old.jsonl")
  mkdirSync(path.dirname(file), { recursive: true })
  const twoDaysAgo = now - 2 * DAY
  const lines = [
    { type: "user", sessionId: "c-old", cwd: product, timestamp: iso(twoDaysAgo), message: { content: "old work" } },
    {
      type: "assistant",
      timestamp: iso(twoDaysAgo + 1000),
      message: {
        id: "o1",
        model: "claude-opus-5-5",
        usage: { input_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 5, output_tokens: 20 },
      },
    },
    { type: "system", subtype: "turn_duration", timestamp: iso(twoDaysAgo + 2000) },
  ]
  writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n")
  const mine = [{ provider: "claude" as const, accountId: "claude:work", dir }]
  const old = dayKey(twoDaysAgo)
  const first = await new ActivityScanner({ historyFile }).scan(mine, 14, now)
  expect(first.map((r) => r.days.get(old))).toEqual([{ prompts: 1, turns: 1, tokens: 30 }])

  // A narrower read (the window starts after that day) keeps the day an earlier read found.
  await new ActivityScanner({ historyFile }).scan(mine, 1, now)
  rmSync(file)
  const after = await new ActivityScanner({ historyFile }).scan(mine, 14, now)
  expect(after).toHaveLength(1)
  const kept = after[0]!
  expect([kept.file, kept.accountId, kept.nativeId, kept.cwd]).toEqual([file, "claude:work", "c-old", product])
  expect(kept.days.get(old)).toEqual({ prompts: 1, turns: 1, tokens: 30 })
  expect(kept.models.get("claude-opus-5-5")!.get(old)).toEqual({
    total: 30,
    input: 10,
    output: 20,
    cacheRead: 5,
    cacheWrite: 0,
  })
  // It counts like a live record: in the report (by its project) and in the year's history.
  const report = buildActivity({
    days: 14,
    now,
    records: after,
    sessions: [],
    events: [],
    projects: [{ id: "p1", name: "product", path: product } as any],
    accounts: [],
  })
  expect(report.byProject[0]!.prompts[11]).toBe(1)
  expect(buildHistory({ records: after, days: 14, now }).first).toBe(old)

  // A second process saving other records keeps this one.
  const otherDir = path.join(home, "claude-2")
  const other = path.join(otherDir, "projects", "q", "new.jsonl")
  mkdirSync(path.dirname(other), { recursive: true })
  writeFileSync(
    other,
    JSON.stringify({ type: "user", sessionId: "c-new", timestamp: iso(now), message: { content: "new" } }) + "\n",
  )
  const second = new ActivityScanner({ historyFile })
  await second.scan([{ provider: "claude", accountId: "claude:home", dir: otherDir }], 14, now)
  const both = await new ActivityScanner({ historyFile }).scan(
    [...mine, { provider: "claude", accountId: "claude:home", dir: otherDir }],
    14,
    now,
  )
  expect(both.map((r) => r.nativeId).sort()).toEqual(["c-new", "c-old"])

  // Records with no work in the days kept are dropped from the file.
  const later = now + 30 * DAY
  await new ActivityScanner({ historyFile, keepDays: 10 }).scan(mine, 60, later)
  const saved = JSON.parse(readFileSync(historyFile, "utf8")).records
  expect(Object.values(saved).map((r: any) => r.nativeId)).toEqual([])
})
