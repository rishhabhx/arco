/**
 * Agents arco did not start: fake Claude Code transcripts, a Codex rollout, an OpenCode database and
 * an Antigravity conversation, written where those tools keep them, show up as sessions with status,
 * usage, diffs and conflicts.
 */
import { afterAll, beforeAll, expect, test } from "bun:test"
import path from "node:path"
import os from "node:os"
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { Database } from "bun:sqlite"
import { agyAsk, agyReply, agyTranscriptPath, writeAgyConversation } from "../../core/test/support/agy-records.ts"
import { removeWhenFree } from "../../core/test/support/cleanup.ts"
import { windowsStartTime } from "../../core/src/platform/pids.ts"
import { MAIN, isolatedEnv } from "./harness.ts"
// The real path, as git reports it (macOS: /private/var/..., Windows: no 8.3 short names).
const tmp = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "arco-watch-")))
const repo = path.join(tmp, "shop")
const other = path.join(tmp, "blog")
const wt = path.join(tmp, "shop-feature")
const claudeDir = path.join(tmp, "claude-config")
const codexHome = path.join(tmp, "codex-home")
const xdgData = path.join(tmp, "xdg-data")
const env = isolatedEnv(tmp, "watch", {
  watch: true,
  extra: {
    CLAUDE_CONFIG_DIR: claudeDir,
    CODEX_HOME: codexHome,
    XDG_DATA_HOME: xdgData,
  },
})
delete (env as Record<string, unknown>).ARCO_SESSION_ID

async function run(args: string[], opts: { stdin?: string; cwd?: string } = {}) {
  const p = Bun.spawn([process.execPath, MAIN, ...args], {
    env,
    cwd: opts.cwd ?? repo,
    stdin: opts.stdin ? new Blob([opts.stdin]) : "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  return { out, err, code }
}
async function arco(...args: string[]) {
  const r = await run([...args, "--json"])
  if (r.code !== 0) throw new Error(`arco ${args.join(" ")} exited ${r.code}: ${r.err}`)
  return r.out.trim() ? JSON.parse(r.out) : null
}
function git(cwd: string, ...args: string[]) {
  const r = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" })
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`)
}
async function waitFor<T>(fn: () => Promise<T | undefined | false>, ms = 20000): Promise<T> {
  const end = Date.now() + ms
  let last: unknown
  while (Date.now() < end) {
    try {
      const v = await fn()
      if (v) return v
    } catch (e) {
      last = e
    }
    await Bun.sleep(250)
  }
  throw new Error(`timed out${last ? `: ${last}` : ""}`)
}
const jsonl = (rows: object[]) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n"
const iso = (msAgo = 0) => new Date(Date.now() - msAgo).toISOString()

function claudeTranscript(id: string, cwd: string, title: string, entrypoint: string) {
  const dir = path.join(claudeDir, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"))
  mkdirSync(dir, { recursive: true })
  const base = { sessionId: id, cwd, gitBranch: "main", entrypoint, version: "2.1.0" }
  writeFileSync(
    path.join(dir, `${id}.jsonl`),
    jsonl([
      { ...base, type: "user", timestamp: iso(60_000), message: { role: "user", content: `please ${title}` } },
      {
        ...base,
        type: "assistant",
        timestamp: iso(50_000),
        message: {
          id: `m-${id}-1`,
          model: "claude-haiku-5-5",
          stop_reason: "tool_use",
          usage: {
            input_tokens: 100,
            output_tokens: 20,
            cache_read_input_tokens: 1000,
            cache_creation_input_tokens: 50,
          },
        },
      },
      {
        ...base,
        type: "assistant",
        timestamp: iso(50_000),
        message: {
          id: `m-${id}-1`,
          model: "claude-haiku-5-5",
          stop_reason: "tool_use",
          usage: {
            input_tokens: 100,
            output_tokens: 25,
            cache_read_input_tokens: 1000,
            cache_creation_input_tokens: 50,
          },
        },
      },
      {
        ...base,
        type: "assistant",
        timestamp: iso(40_000),
        message: {
          id: `m-${id}-2`,
          model: "claude-haiku-5-5",
          stop_reason: "end_turn",
          usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        },
      },
      { type: "ai-title", sessionId: id, aiTitle: title },
      { type: "cost-state", sessionId: id, totalCostUSD: 0.0123 },
    ]),
  )
}

const codexId = "019a0000-0000-7000-8000-00000000c0de"
const now = new Date()
const codexFile = path.join(
  codexHome,
  "sessions",
  String(now.getFullYear()),
  String(now.getMonth() + 1).padStart(2, "0"),
  String(now.getDate()).padStart(2, "0"),
  `rollout-test-${codexId}.jsonl`,
)

beforeAll(() => {
  for (const [dir, file, text] of [
    [repo, "cart.ts", "export const total = (a: number, b: number) => a + b\n"],
    [other, "post.md", "# hello\n"],
  ] as const) {
    mkdirSync(dir, { recursive: true })
    git(dir, "init", "-q", "-b", "main")
    writeFileSync(path.join(dir, file), text)
    git(dir, "add", "-A")
    git(dir, "-c", "user.email=t@e", "-c", "user.name=t", "commit", "-qm", "init")
  }
  git(repo, "worktree", "add", "-q", "-b", "feature", wt)

  // Two editor windows on the same checkout, both editing cart.ts; a Codex session in another
  // worktree of the same repo editing the same line; an OpenCode session in an unrelated repo.
  writeFileSync(path.join(repo, "cart.ts"), "export const total = (a: number, b: number) => a + b + 1\n")
  writeFileSync(path.join(wt, "cart.ts"), "export const total = (a: number, b: number) => (a + b) * 2\n")
  claudeTranscript("11111111-1111-4111-8111-111111111111", repo, "fix cart rounding", "claude-vscode")
  claudeTranscript("22222222-2222-4222-8222-222222222222", repo, "add cart tests", "cli")
  // Recent, but its folder is gone (a removed worktree): nothing to show, so not listed.
  claudeTranscript(
    "33333333-3333-4333-8333-333333333333",
    path.join(tmp, "removed-worktree"),
    "work in a removed worktree",
    "cli",
  )

  mkdirSync(path.dirname(codexFile), { recursive: true })
  writeFileSync(
    codexFile,
    jsonl([
      {
        timestamp: iso(30_000),
        type: "session_meta",
        payload: { id: codexId, cwd: wt, originator: "codex_vscode", source: "vscode", timestamp: iso(30_000) },
      },
      { timestamp: iso(29_000), type: "turn_context", payload: { cwd: wt, model: "gpt-6-luna" } },
      { timestamp: iso(28_000), type: "event_msg", payload: { type: "task_started", turn_id: "t1" } },
      {
        timestamp: iso(27_000),
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: {
              input_tokens: 5000,
              cached_input_tokens: 4000,
              output_tokens: 300,
              reasoning_output_tokens: 100,
              total_tokens: 5300,
            },
          },
          rate_limits: {
            primary: { used_percent: 12.5, window_minutes: 300, resets_at: 2000000000 },
            secondary: { used_percent: 40, window_minutes: 10080, resets_at: 2000500000 },
            plan_type: "plus",
          },
        },
      },
    ]),
  )

  mkdirSync(path.join(xdgData, "opencode"), { recursive: true })
  const db = new Database(path.join(xdgData, "opencode", "opencode.db"))
  db.run(`create table session_v2 (id text primary key, parent_id text, directory text, title text, model text, cost real, tokens_input integer,
    tokens_output integer, tokens_reasoning integer, tokens_cache_read integer, tokens_cache_write integer, time_created integer,
    time_updated integer, time_busy integer, time_idle integer, time_archived integer)`)
  const t = Date.now()
  db.run(
    `insert into session_v2 values ('ses_blog1', null, ?, 'draft post', 'opencode/free-model', 0, 900, 80, 0, 0, 0, ?, ?, ?, ?, null)`,
    [other, t - 20_000, t - 5_000, t - 20_000, t - 5_000],
  )
  db.close()
})

afterAll(async () => {
  await run(["daemon", "stop"])
  await Bun.sleep(500)
  await removeWhenFree(tmp)
}, 30000)

const byTitle = (list: any[], t: string) => list.find((s) => s.title === t)

test("agents started outside arco appear, across checkouts and repos, with status and usage", async () => {
  const sessions = await waitFor(async () => {
    const { sessions } = await arco("ls")
    return sessions.filter((s: any) => s.kind === "external").length >= 4 && sessions
  })
  const vscode = byTitle(sessions, "fix cart rounding")
  const cli = byTitle(sessions, "add cart tests")
  const codex = sessions.find((s: any) => s.agent === "codex")
  const oc = byTitle(sessions, "draft post")

  expect(vscode.meta.where).toBe("VS Code")
  expect(vscode.status).toBe("waiting")
  expect(cli.meta.where).toBe("terminal")
  expect(path.resolve(vscode.repoPath).toLowerCase()).toBe(path.resolve(repo).toLowerCase())
  // Usage: streamed duplicates of one message count once; the cost is labeled as an estimate.
  expect(vscode.meta.usage.tokens).toEqual({ input: 110, output: 30, cacheRead: 1000, cacheWrite: 50, reasoning: 0 })
  expect(vscode.meta.usage.tokensSource).toBe("counted")
  expect(vscode.meta.usage.costSource).toBe("estimated")

  expect(codex.status).toBe("working")
  expect(codex.meta.where).toBe("VS Code")
  expect(codex.branch).toBe("feature")
  expect(codex.meta.usage.tokensSource).toBe("reported")
  expect(codex.meta.usage.limits.map((l: any) => [l.name, l.usedPercent])).toEqual([
    ["5h", 12.5],
    ["weekly", 40],
  ])

  expect(path.resolve(oc.repoPath).toLowerCase()).toBe(path.resolve(other).toLowerCase())
  expect(oc.status).toBe("waiting")
  expect(oc.meta.usage.model).toBe("opencode/free-model")

  expect(byTitle(sessions, "work in a removed worktree")).toBeUndefined()
})

test("usage totals keep each number's source and never count missing data as zero", async () => {
  const u = await arco("usage")
  const claude = u.providers.find((p: any) => p.key === "claude")
  expect(claude).toMatchObject({
    sessions: 2,
    withTokens: 2,
    tokensSource: "counted",
    withCost: 2,
    costSource: "estimated",
  })
  expect(claude.tokens).toEqual({ input: 220, output: 60, cacheRead: 2000, cacheWrite: 100, reasoning: 0 })
  expect(claude.costUSD).toBeCloseTo(0.0246, 6)
  // Codex reports tokens but no cost: unknown, not $0. Its plan limits belong to the account.
  const codex = u.providers.find((p: any) => p.key === "codex")
  expect(codex).toMatchObject({ tokensSource: "reported", costUSD: null, costSource: "unknown", limits: null })
  const codexAccount = u.accounts.find((a: any) => a.key.startsWith("codex"))
  expect(codexAccount).toMatchObject({ limitsSource: "reported", plan: "plus" })
  expect(codexAccount.limits.map((l: any) => [l.name, l.usedPercent])).toEqual([
    ["5h", 12.5],
    ["weekly", 40],
  ])
  // The total is as good as its weakest part, and a lower bound where data is missing.
  expect(u.total).toMatchObject({
    sessions: 4,
    withTokens: 4,
    tokensSource: "counted",
    withCost: 3,
    costSource: "estimated",
  })

  const human = await run(["usage"])
  expect(human.code).toBe(0)
  expect(human.out).toContain("≥~$0.02 est.")
  expect(human.out).toContain("5h 13%")
  expect(human.out).toMatch(/codex\s.*unknown/)
})

test("conflicts: same checkout flagged, cross-worktree overlap predicted exactly", async () => {
  const { reports } = await arco("conflicts")
  const r = reports.find((x: any) => path.resolve(x.repoPath).toLowerCase() === path.resolve(repo).toLowerCase())
  expect(r.shared.length).toBe(1)
  expect(r.shared[0].sessions.length).toBe(2)
  expect(r.overlaps.map((o: any) => o.path)).toEqual(["cart.ts"])
  expect(r.conflicts.length).toBe(2) // codex vs each of the two sessions in the main checkout
  expect(r.conflicts[0].files).toEqual(["cart.ts"])
  // Snapshots of every session's changes: seconds on a loaded Windows runner.
}, 30_000)

test("diff works for an outside session; attaching explains why it can't", async () => {
  const { sessions } = await arco("ls")
  const codex = sessions.find((s: any) => s.agent === "codex")
  const d = await arco("diff", codex.id)
  expect(d.files.map((f: any) => f.path)).toEqual(["cart.ts"])
  expect(d.baseRef).toBe("main")
  const r = await run(["attach", codex.id, "--json"])
  expect(r.code).toBe(1)
  expect(JSON.parse(r.err).reason).toBe("external_session")
  const a = await run(["adopt", codex.id, "--detach", "--json"])
  expect(JSON.parse(a.err).reason).toBe("still_active")
})

test("records and global hooks update status live", async () => {
  appendFileSync(
    codexFile,
    jsonl([{ timestamp: iso(), type: "event_msg", payload: { type: "task_complete", turn_id: "t1" } }]),
  )
  await waitFor(async () => (await arco("ls")).sessions.find((s: any) => s.agent === "codex")?.status === "waiting")

  const hook = await run(["hook", "claude", "Notification", "--external"], {
    stdin: JSON.stringify({
      session_id: "11111111-1111-4111-8111-111111111111",
      message: "Claude needs your permission to use Bash",
    }),
  })
  expect(hook.code).toBe(0)
  expect(hook.out).toBe("")
  const s = await waitFor(async () => {
    const x = byTitle((await arco("ls")).sessions, "fix cart rounding")
    return x?.attention === "permission" && x
  })
  expect(s.status).toBe("waiting")
})

test("Claude Code's own status, from its running process: working, needing you, and closed", async () => {
  const id = "44444444-4444-4444-8444-444444444444"
  claudeTranscript(id, repo, "tidy the checkout", "cli")
  // A running Claude Code process: this test's own, so the id is alive (and on Windows, started when it says).
  const procFile = path.join(claudeDir, "sessions", `${process.pid}.json`)
  mkdirSync(path.dirname(procFile), { recursive: true })
  const started = windowsStartTime(process.pid)
  const proc = (status: string) =>
    writeFileSync(
      procFile,
      JSON.stringify({
        pid: process.pid,
        sessionId: id,
        cwd: repo,
        startedAt: Date.now() - 60_000,
        ...(typeof started === "bigint" ? { procStart: String(started) } : {}),
        kind: "interactive",
        entrypoint: "cli",
        pidDomain: `${process.platform}:${os.hostname().toLowerCase()}`,
        status,
        updatedAt: Date.now(),
        statusUpdatedAt: Date.now(),
      }),
    )
  // The transcript's last turn ended, so it alone would read as waiting; the process says a turn is running.
  proc("busy")
  const working = await waitFor(async () => {
    const s = byTitle((await arco("ls")).sessions, "tidy the checkout")
    return s?.status === "working" && s
  }, 30_000)
  expect(working.meta.statusSource).toBe("agent")
  expect(working.attention).toBeNull()

  proc("waiting")
  await waitFor(async () => {
    const s = byTitle((await arco("ls")).sessions, "tidy the checkout")
    return s?.status === "waiting" && s.attention === "input"
  })

  // Its process ends: the conversation was closed.
  rmSync(procFile)
  await waitFor(async () => byTitle((await arco("ls")).sessions, "tidy the checkout")?.status === "idle")
})

test("an Antigravity conversation started outside arco shows with its folder, status and tokens", async () => {
  const home = path.join(env.ARCO_GEMINI_HOME, "antigravity-cli")
  const id = "7c0ffee0-0000-4000-8000-00000000a6e1"
  writeAgyConversation(home, id, other, [
    agyAsk("write the changelog\nfor the blog", iso(30_000)),
    agyReply(iso(25_000), { input: 1000, cacheRead: 0, output: 20 }, ["write_file"]),
    {
      step_index: 2,
      source: "SYSTEM",
      type: "GENERIC",
      status: "DONE",
      created_at: iso(24_000),
      content: "wrote CHANGELOG.md",
    },
    agyReply(iso(20_000), { input: 200, cacheRead: 800, output: 14 }),
  ])
  // Its folder isn't recorded: nothing to place it in, so it isn't listed.
  writeAgyConversation(home, "7c0ffee0-0000-4000-8000-00000000a6e2", null, [agyAsk("lost conversation", iso(10_000))])

  const agy = await waitFor(async () => (await arco("ls")).sessions.find((s: any) => s.agent === "antigravity"), 30_000)
  expect(agy.kind).toBe("external")
  expect(agy.title).toBe("write the changelog")
  expect(path.resolve(agy.repoPath).toLowerCase()).toBe(path.resolve(other).toLowerCase())
  expect(agy.meta.where).toBe("terminal")
  // A reply that called no tool ended the turn.
  expect(agy.status).toBe("waiting")
  // agy's own counts per step, input without cache reads; no cost, and no limits read for a home
  // that may not be the signed-in account's.
  expect(agy.meta.usage).toMatchObject({
    model: "gemini-4-hydrogen-low",
    tokensSource: "reported",
    costUSD: null,
    costSource: "unknown",
    limits: null,
  })
  expect(agy.meta.usage.tokens).toEqual({ input: 1200, output: 34, cacheRead: 800, cacheWrite: 0, reasoning: 0 })
  expect((await arco("ls")).sessions.filter((s: any) => s.agent === "antigravity").length).toBe(1)

  appendFileSync(agyTranscriptPath(home, id), jsonl([agyAsk("now the readme", iso())]))
  await waitFor(
    async () => (await arco("ls")).sessions.find((s: any) => s.agent === "antigravity")?.status === "working",
  )
  // New conversations turn up on the watcher's next folder listing, up to 15 s away.
}, 45_000)

test("Claude Code's cost adds up its runs and ignores a run's empty record", async () => {
  const id = "22222222-2222-4222-8222-222222222222"
  const file = path.join(claudeDir, "projects", repo.replace(/[^a-zA-Z0-9]/g, "-"), `${id}.jsonl`)
  const cost = async () => byTitle((await arco("ls")).sessions, "add cart tests")?.meta.usage.costUSD
  await waitFor(async () => (await cost()) !== undefined)
  // A resumed session starts a new run: its first record, before any use, says $0 and is no reading.
  appendFileSync(file, jsonl([{ type: "cost-state", sessionId: id, startTime: 2, totalCostUSD: 0, modelUsage: {} }]))
  await Bun.sleep(1500)
  expect(await cost()).toBeCloseTo(0.0123, 6)
  // Each run reports its own total: the session's cost is their sum, the latest record per run.
  appendFileSync(
    file,
    jsonl([
      { type: "cost-state", sessionId: id, startTime: 2, totalCostUSD: 0.01, modelUsage: { "claude-haiku-5-5": {} } },
    ]),
  )
  await waitFor(async () => Math.abs(((await cost()) ?? 0) - 0.0223) < 1e-6)
  appendFileSync(
    file,
    jsonl([
      { type: "cost-state", sessionId: id, startTime: 2, totalCostUSD: 0.015, modelUsage: { "claude-haiku-5-5": {} } },
    ]),
  )
  await waitFor(async () => Math.abs(((await cost()) ?? 0) - 0.0273) < 1e-6)
}, 30_000)
