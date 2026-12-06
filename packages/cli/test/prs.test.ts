/**
 * Watching a session's pull request, with a stand-in gh (fake-gh.cjs) answering from a file the
 * test changes, and a stand-in Claude Code (fake-claude.cjs) whose conversation record shows what
 * arco typed into it. arco looks every half second here.
 */
import { afterAll, beforeAll, expect, test } from "bun:test"
import path from "node:path"
import os from "node:os"
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { Store } from "../../core/src/store.ts"
import { removeWhenFree } from "../../core/test/support/cleanup.ts"
import { envWithBin } from "./env.ts"

const MAIN = path.resolve(import.meta.dir, "../src/main.ts")
const tmp = mkdtempSync(path.join(os.tmpdir(), "arco-prs-"))
const repo = path.join(tmp, "proj")
const fakeBin = path.join(tmp, "bin")
const ghState = path.join(tmp, "gh.json")
const noticeLog = path.join(tmp, "notices.jsonl")
const win = process.platform === "win32"
const canRun = Boolean(Bun.which("node")) && (!win || Boolean(Bun.which("bash")))

const env = {
  ...envWithBin(fakeBin),
  ARCO_HOME: path.join(tmp, "home"),
  ARCO_AGENTS_DIR: path.join(tmp, "agents"),
  ARCO_GEMINI_HOME: path.join(tmp, "gemini"),
  ARCO_SOCKET: win ? `\\\\.\\pipe\\arco-prs-${process.pid}` : path.join(tmp, "s.sock"),
  ARCO_SELF: JSON.stringify([process.execPath, MAIN]),
  ARCO_WATCH: "0",
  CLAUDE_CONFIG_DIR: path.join(tmp, "claude"),
  ARCO_PR_POLL_MS: "500",
  ARCO_NOTIFY_LOG: noticeLog,
  FAKE_GH_STATE: ghState,
}

async function run(...args: string[]) {
  const p = Bun.spawn([process.execPath, MAIN, ...args, "--json"], { env, cwd: repo, stdout: "pipe", stderr: "pipe" })
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  return { code, out: out.trim() ? JSON.parse(out) : null, err: err.trim() }
}
async function arco(...args: string[]) {
  const r = await run(...args)
  if (r.code !== 0) throw new Error(`arco ${args.join(" ")} exited ${r.code}: ${r.err}`)
  return r.out
}
async function waitFor<T>(fn: () => Promise<T | undefined | false | null>, ms = 30000): Promise<T> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const v = await fn().catch(() => null)
    if (v) return v
    await Bun.sleep(200)
  }
  throw new Error(`timed out\n${explain()}`)
}
/** What the daemon, gh and the stand-in saw: for a run that timed out where it can't be watched. */
function explain(): string {
  const tail = (f: string, n: number) =>
    existsSync(f) ? readFileSync(f, "utf8").split("\n").slice(-n).join("\n") : "(none)"
  const typed: string[] = []
  for (const f of new Bun.Glob("projects/*/*.jsonl").scanSync({ cwd: path.join(tmp, "claude"), absolute: true }))
    for (const line of readFileSync(f, "utf8").split("\n")) {
      if (!line.includes('"type":"user"')) continue
      const rec = JSON.parse(line)
      typed.push(
        `${path.basename(f).slice(0, 8)} ${String(rec.timestamp ?? "").slice(11, 23)}: ${JSON.stringify(String(rec.message?.content ?? "")).slice(0, 240)}`,
      )
    }
  const sessions: string[] = []
  try {
    const store = new Store(path.join(tmp, "home", "arco.db"))
    try {
      for (const x of store.listSessions()) {
        const m = x.meta as any
        sessions.push(
          `${x.id} ${x.status} attention=${x.attention} pending=${JSON.stringify(m.prPending ?? null)?.slice(0, 120)} pr=${JSON.stringify(m.pr ?? null)?.slice(0, 200)}`,
        )
        for (const e of store.listEvents(x.id, 40))
          sessions.push(
            `  ${new Date(e.ts).toISOString().slice(11, 23)} ${e.type} ${JSON.stringify(e.data).slice(0, 100)}`,
          )
      }
    } finally {
      store.db.close()
    }
  } catch (e) {
    sessions.push(String(e))
  }
  return [
    `sessions:\n${sessions.join("\n")}`,
    `daemon log:\n${tail(path.join(tmp, "home", "logs", "daemon.log"), 40)}`,
    `gh calls:\n${tail(ghState + ".calls", 20)}`,
    `typed:\n${typed.join("\n")}`,
    `shown:\n${shown()
      .map((n) => n.title)
      .join("\n")}`,
  ].join("\n")
}
const git = (cwd: string, ...a: string[]) =>
  Bun.spawnSync(["git", ...a], { cwd, stdout: "pipe" })
    .stdout.toString()
    .trim()
const session = async (id: string) => (await arco("ls")).sessions.find((s: any) => s.id === id)

/**
 * What the stand-in was asked, in order, from its conversation's record. It takes typing that
 * pauses for 400 ms as two messages, and a long paste can, so check the whole conversation.
 */
function asked(agentSessionId: string): string[] {
  const out: string[] = []
  for (const f of new Bun.Glob(`projects/*/${agentSessionId}.jsonl`).scanSync({
    cwd: path.join(tmp, "claude"),
    absolute: true,
  })) {
    for (const line of readFileSync(f, "utf8").split("\n"))
      if (line.trim()) {
        const rec = JSON.parse(line)
        if (rec.type === "user") out.push(String(rec.message?.content ?? ""))
      }
  }
  return out
}
/** How many times arco typed PR news into the session, from the daemon's event log. */
function wakes(id: string) {
  const store = new Store(path.join(tmp, "home", "arco.db"))
  try {
    return store.listEvents(id, 500).filter((e) => e.type === "pr_woke").length
  } finally {
    store.db.close()
  }
}
const shown = (): { title: string; body: string }[] =>
  existsSync(noticeLog)
    ? readFileSync(noticeLog, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : []

/** The PR gh shows for the branch. */
let branch = ""
const pr = (over: Record<string, unknown> = {}) => ({
  number: 12,
  url: "https://github.com/acme/proj/pull/12",
  state: "OPEN",
  isDraft: false,
  mergeable: "MERGEABLE",
  headRefOid: "aaa",
  statusCheckRollup: [{ __typename: "CheckRun", name: "test", status: "IN_PROGRESS", conclusion: "" }],
  reviews: [],
  comments: [],
  ...over,
})
const setGh = (view: Record<string, unknown> | null, extra: Record<string, unknown> = {}) =>
  writeFileSync(ghState, JSON.stringify({ user: "me", prs: view ? { [branch]: view } : {}, ...extra }))

beforeAll(() => {
  mkdirSync(repo, { recursive: true })
  git(repo, "init", "-q", "-b", "main")
  git(repo, "config", "user.email", "t@example.com")
  git(repo, "config", "user.name", "t")
  writeFileSync(path.join(repo, "a.txt"), "a\n")
  git(repo, "add", "-A")
  git(repo, "commit", "-qm", "init")
  mkdirSync(fakeBin, { recursive: true })
  for (const [name, script] of [
    ["claude", "fake-claude.cjs"],
    ["gh", "fake-gh.cjs"],
  ] as const) {
    copyFileSync(path.join(import.meta.dir, "fakes", script), path.join(fakeBin, script))
    // Written like npm's shims, which resolveArgv reads to run the script without cmd.exe.
    if (win) writeFileSync(path.join(fakeBin, `${name}.cmd`), `@ECHO off\r\nnode "%dp0%\\${script}" %*\r\n`)
    else {
      writeFileSync(path.join(fakeBin, name), `#!/bin/sh\nexec node "${path.join(fakeBin, script)}" "$@"\n`)
      chmodSync(path.join(fakeBin, name), 0o755)
    }
  }
  setGh(null)
})

afterAll(async () => {
  if (process.env.KEEP_PRS_TMP) {
    console.log(
      "calls:\n" +
        readFileSync(ghState + ".calls", "utf8")
          .split("\n")
          .slice(-25)
          .join("\n"),
    )
    console.log(
      "shown:\n" +
        shown()
          .map((n) => n.title)
          .join("\n"),
    )
    console.log("tmp:", tmp)
  }
  await run("daemon", "stop")
  await Bun.sleep(500)
  await removeWhenFree(tmp)
}, 30000)

let s: any

test.skipIf(!canRun)(
  "a failed check and reviewers' comments wake the agent; its own words don't",
  async () => {
    s = (await arco("new", "--agent", "claude", "--worktree", "--title", "pr work", "write one.txt")).session
    branch = s.branch
    await waitFor(async () => (await session(s.id))?.status === "waiting")
    // No pull request yet: nothing to watch.
    expect((await run("pr", s.id, "--watch")).err).toContain("no_pr")
    setGh(pr())
    const w = await arco("pr", s.id, "--watch")
    expect(w.pr.snapshot).toMatchObject({ number: 12, checks: { test: "pending" } })

    setGh(
      pr({ statusCheckRollup: [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "FAILURE" }] }),
    )
    await waitFor(async () =>
      asked(s.agentSessionId).some((m) => m.includes("Your pull request #12") && m.includes("a check failed: test")),
    )
    await waitFor(async () => shown().some((n) => n.title === "arco · PR #12: check test failed"))

    await waitFor(async () => (await session(s.id))?.status === "waiting")
    setGh(
      pr({
        headRefOid: "bbb",
        statusCheckRollup: [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS" }],
        reviews: [{ id: "r1", author: { login: "alice" }, state: "CHANGES_REQUESTED", body: "rename it" }],
        comments: [{ id: "c1", author: { login: "me" }, body: "my own reply" }],
      }),
      {
        lines: { "12": [{ id: 7, user: { login: "bot" }, body: "typo here", path: "a.txt", line: 1, html_url: "u" }] },
      },
    )
    const all = () => asked(s.agentSessionId).join("\n")
    await waitFor(async () => all().includes("review from alice") && all().includes("comment from bot"))
    expect(all()).toContain("review from alice (changes requested): rename it")
    expect(all()).toContain("comment from bot on a.txt:1: typo here")
    expect(all()).not.toContain("my own reply")
    // One notification, or two when the test changed gh's answers between a look's two calls.
    const told = () =>
      shown()
        .map((n) => `${n.title}\n${n.body}`)
        .filter((t) => t.includes("PR #12:") && !t.includes("check test failed"))
        .join(" | ")
    await waitFor(async () => told().includes("checks passed") && told().includes("alice") && told().includes("bot"))
  },
  60000,
)

test.skipIf(!canRun)(
  "a merge marks the session done and ends the watching",
  async () => {
    await waitFor(async () => (await session(s.id))?.status === "waiting")
    const before = wakes(s.id)
    setGh(pr({ state: "MERGED" }))
    const done = await waitFor(async () => {
      const x = await session(s.id)
      return x?.done && x.meta.pr?.watching === false ? x : null
    })
    expect(done.meta.pr.note).toBe("stopped watching: the pull request was merged")
    await waitFor(async () => shown().some((n) => n.title === "arco · PR #12: merged"))
    // Nothing typed into the agent for a merge.
    expect(wakes(s.id)).toBe(before)
  },
  60000,
)

test.skipIf(!canRun)(
  "gh failing again and again ends the watching, saying why",
  async () => {
    const t = (await arco("new", "--agent", "claude", "--worktree", "--title", "flaky gh", "write two.txt")).session
    branch = t.branch
    await waitFor(async () => (await session(t.id))?.status === "waiting")
    setGh(pr({ number: 13 }))
    await arco("pr", t.id, "--watch")
    // Every look fails: gh answers nothing it understands.
    writeFileSync(ghState, "{ not json")
    const stopped = await waitFor(async () => {
      const x = await session(t.id)
      return x?.meta.pr?.watching === false ? x : null
    }, 30000)
    expect(stopped.meta.pr.note).toMatch(/^stopped watching: gh failed 8 times in a row/)
    // Unwatch, by the session's own setting.
    expect((await arco("pr", t.id, "--unwatch")).pr?.watching).toBe(false)
    expect((await session(t.id)).meta.prefs.watchPr).toBe(false)
  },
  60000,
)

test.skipIf(!canRun)(
  "news that comes in two looks during one long turn reaches the agent whole, once the turn ends",
  async () => {
    const pr14 = (over: Record<string, unknown> = {}) =>
      pr({ number: 14, url: "https://github.com/acme/proj/pull/14", statusCheckRollup: [], ...over })
    const u = (await arco("new", "--agent", "claude", "--worktree", "--title", "long turn", "write three.txt")).session
    branch = u.branch
    await waitFor(async () => (await session(u.id))?.status === "waiting")
    setGh(pr14())
    await arco("pr", u.id, "--watch")
    await arco("send", u.id, "take your time, then write four.txt")
    await waitFor(async () => (await session(u.id))?.status === "working")
    // A review while it works: held for after its turn.
    setGh(pr14({ reviews: [{ id: "r9", author: { login: "alice" }, state: "COMMENTED", body: "first point" }] }))
    await waitFor(async () => String((await session(u.id))?.meta.prPending ?? "").includes("first point"))
    // Then a line comment, in a later look: added to what's held, not put in its place.
    setGh(pr14({ reviews: [{ id: "r9", author: { login: "alice" }, state: "COMMENTED", body: "first point" }] }), {
      lines: {
        "14": [{ id: 21, user: { login: "bot" }, body: "second point", path: "a.txt", line: 1, html_url: "u" }],
      },
    })
    const held = await waitFor(async () => {
      const p = String((await session(u.id))?.meta.prPending ?? "")
      return p.includes("second point") ? p : null
    })
    expect(held).toContain("first point")
    const told = await waitFor(async () => asked(u.agentSessionId).find((m) => m.includes("Your pull request #14")))
    expect(told).toContain("review from alice (commented): first point")
    expect(told).toContain("comment from bot on a.txt:1: second point")
    expect((await session(u.id)).meta.prPending ?? null).toBeNull()
  },
  60000,
)
