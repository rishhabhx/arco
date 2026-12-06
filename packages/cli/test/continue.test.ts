/**
 * Sessions across a daemon restart, and past a usage limit, driven by a stand-in Claude Code
 * (fake-claude.cjs) that runs the real hooks and keeps its conversation's record, so resuming and
 * the prompts arco types can be checked without spending tokens. A crash is staged in the database
 * between two daemons; limits reset within seconds, and arco waits a third of a second past them.
 */
import { afterAll, beforeAll, expect, test } from "bun:test"
import path from "node:path"
import os from "node:os"
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { Store } from "../../core/src/store.ts"
import { removeWhenFree } from "../../core/test/support/cleanup.ts"
import { envWithBin } from "./env.ts"

const MAIN = path.resolve(import.meta.dir, "../src/main.ts")
const tmp = mkdtempSync(path.join(os.tmpdir(), "arco-continue-"))
const repo = path.join(tmp, "proj")
const home = path.join(tmp, "home")
const fakeBin = path.join(tmp, "bin")
const win = process.platform === "win32"
const canRun = Boolean(Bun.which("node")) && (!win || Boolean(Bun.which("bash")))

const env = {
  ...envWithBin(fakeBin),
  ARCO_HOME: home,
  ARCO_AGENTS_DIR: path.join(tmp, "agents"),
  ARCO_GEMINI_HOME: path.join(tmp, "gemini"),
  ARCO_SOCKET: win ? `\\\\.\\pipe\\arco-continue-${process.pid}` : path.join(tmp, "s.sock"),
  ARCO_SELF: JSON.stringify([process.execPath, MAIN]),
  ARCO_WATCH: "0",
  CLAUDE_CONFIG_DIR: path.join(tmp, "claude"),
  ARCO_LIMIT_GRACE_MS: "300",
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
  throw new Error("timed out")
}
const session = async (id: string) => (await arco("ls")).sessions.find((s: any) => s.id === id)
const git = (cwd: string, ...a: string[]) =>
  Bun.spawnSync(["git", ...a], { cwd, stdout: "pipe" })
    .stdout.toString()
    .trim()

/** What the stand-in was asked, in order, from its conversation's record. */
function asked(agentSessionId: string): string[] {
  const files = [
    ...new Bun.Glob(`projects/*/${agentSessionId}.jsonl`).scanSync({ cwd: path.join(tmp, "claude"), absolute: true }),
  ]
  const out: string[] = []
  for (const f of files) {
    for (const line of readFileSync(f, "utf8").split("\n")) {
      if (!line.trim()) continue
      const rec = JSON.parse(line)
      if (rec.type === "user") out.push(String(rec.message?.content ?? ""))
    }
  }
  return out
}

/** The session's events, read from the database (the daemon keeps writing it meanwhile). */
function events(id: string) {
  const store = new Store(path.join(home, "arco.db"))
  try {
    return store.listEvents(id, 500).sort((a, b) => a.id - b.id)
  } finally {
    store.db.close()
  }
}

/** Changes the session's record while no daemon runs, as a daemon that ended mid-turn leaves it. */
function stage(id: string, change: (s: any) => Record<string, unknown>) {
  const store = new Store(path.join(home, "arco.db"))
  try {
    store.updateSession(id, change(store.getSession(id)))
  } finally {
    store.db.close()
  }
}

const CUT_SHORT = "cut your last turn short"
const RESET = "Your usage limit has reset"
const config = path.join(home, "config.toml")
const held = (id: string) =>
  waitFor(async () => {
    const x = await session(id)
    return x?.meta.blocker === "usage limit" && x.status === "waiting" ? x : null
  })
let s: any

beforeAll(() => {
  mkdirSync(repo, { recursive: true })
  git(repo, "init", "-q", "-b", "main")
  git(repo, "config", "user.email", "t@example.com")
  git(repo, "config", "user.name", "t")
  writeFileSync(path.join(repo, "a.txt"), "a\n")
  git(repo, "add", "-A")
  git(repo, "commit", "-qm", "init")

  mkdirSync(fakeBin, { recursive: true })
  copyFileSync(path.join(import.meta.dir, "fakes", "fake-claude.cjs"), path.join(fakeBin, "fake-claude.cjs"))
  // Written like npm's shims, which resolveArgv reads to run the script without cmd.exe.
  if (win) writeFileSync(path.join(fakeBin, "claude.cmd"), `@ECHO off\r\nnode "%dp0%\\fake-claude.cjs" %*\r\n`)
  else {
    writeFileSync(
      path.join(fakeBin, "claude"),
      `#!/bin/sh\nexec node "${path.join(fakeBin, "fake-claude.cjs")}" "$@"\n`,
    )
    chmodSync(path.join(fakeBin, "claude"), 0o755)
  }
})

afterAll(async () => {
  await run("daemon", "stop")
  await Bun.sleep(500)
  await removeWhenFree(tmp)
}, 30000)

test.skipIf(!canRun)(
  "a turn a restart cuts short resumes, and the agent is asked to go on",
  async () => {
    s = (
      await arco(
        "new",
        "--agent",
        "claude",
        "--no-worktree",
        "--title",
        "long turn",
        "take your time, then write one.txt",
      )
    ).session
    await waitFor(async () => (await session(s.id))?.status === "working")
    const r = await arco("daemon", "restart")
    expect(r.before.stopped.map((x: any) => x.id)).toEqual([s.id])
    expect(r.continued.map((x: any) => x.id)).toEqual([s.id])
    expect(r.detached).toEqual([])
    // Its conversation goes on: the same record gets arco's prompt, and that turn ends.
    await waitFor(async () => asked(s.agentSessionId).some((m) => m.includes(CUT_SHORT)))
    expect(asked(s.agentSessionId)[0]).toContain("take your time")
    await waitFor(async () => (await session(s.id))?.status === "waiting")
    const types = events(s.id).map((e) => e.type)
    expect(types).toContain("turn_continued")
    expect(events(s.id).find((e) => e.type === "continued")?.data).toMatchObject({
      from: "working",
      cause: "stopped",
      turn: true,
    })
  },
  60000,
)

test.skipIf(!canRun)(
  "a session waiting between turns comes back without a prompt",
  async () => {
    const before = asked(s.agentSessionId).length
    const r = await arco("daemon", "restart")
    expect(r.continued.map((x: any) => x.id)).toEqual([s.id])
    await waitFor(async () => {
      const now = await session(s.id)
      return now?.status === "waiting" && now.pid !== null
    })
    // Past when arco would have typed into it (it waits for the agent to settle first).
    await Bun.sleep(5000)
    expect(asked(s.agentSessionId).length).toBe(before)
    const last = events(s.id)
      .filter((e) => e.type === "continued")
      .pop()
    expect(last?.data).toMatchObject({ from: "waiting", turn: false })
  },
  60000,
)

test.skipIf(!canRun)(
  "after a crash a cut-off turn continues, until crashes come too often in a row",
  async () => {
    // Three recoveries in a row already: this one leaves it for a person.
    await arco("daemon", "stop")
    stage(s.id, (x) => ({
      status: "working",
      pid: 1,
      meta: { ...x.meta, continuation: null, recoveries: { count: 3, at: Date.now() } },
    }))
    await waitFor(async () => (await session(s.id))?.status === "detached")
    const held = await session(s.id)
    expect(held.pid).toBeNull()
    expect(held.meta.notContinued).toContain("3 times in a row")

    // The first crash in a while continues it, and asks it to go on.
    const before = asked(s.agentSessionId).filter((m) => m.includes(CUT_SHORT)).length
    await arco("daemon", "stop")
    stage(s.id, (x) => ({ status: "working", pid: 1, meta: { ...x.meta, continuation: null, recoveries: null } }))
    await waitFor(async () => (await session(s.id))?.pid != null)
    expect((await session(s.id)).meta.notContinued ?? null).toBeNull()
    await waitFor(async () => asked(s.agentSessionId).filter((m) => m.includes(CUT_SHORT)).length > before)
    expect(
      events(s.id)
        .filter((e) => e.type === "continued")
        .pop()?.data,
    ).toMatchObject({ from: "working", cause: "lost", turn: true })
    // Its turn ends, and with it the run of recoveries.
    await waitFor(async () => {
      const now = await session(s.id)
      return now?.status === "waiting" && !now.meta.recoveries
    })
  },
  90000,
)

test.skipIf(!canRun)(
  "a session held by its usage limit goes on once the limit resets",
  async () => {
    const l = (
      await arco(
        "new",
        "--agent",
        "claude",
        "--no-worktree",
        "--title",
        "limited",
        "write two.txt [limit try again in 3 seconds]",
      )
    ).session
    const h = await held(l.id)
    expect(h.meta.limitReset.source).toBe("message")
    expect(h.meta.limitReset.at).toBeGreaterThan(Date.now() - 3000)
    expect(h.meta.resumeAtReset).toBe(true)
    await waitFor(async () => asked(l.agentSessionId).some((m) => m.includes(RESET)))
    await waitFor(async () => {
      const x = await session(l.id)
      return x?.status === "waiting" && !x.meta.blocker
    })
    expect(events(l.id).map((e) => e.type)).toEqual(expect.arrayContaining(["limit", "limit_resumed"]))
  },
  60000,
)

test.skipIf(!canRun)(
  "with that off it waits to be asked; a reset nothing names can't be waited for",
  async () => {
    writeFileSync(config, "[sessions]\nresumeAtLimitReset = false\n")
    try {
      const l = (
        await arco(
          "new",
          "--agent",
          "claude",
          "--no-worktree",
          "--title",
          "limited, by hand",
          "write three.txt [limit try again in 2 seconds]",
        )
      ).session
      const h = await held(l.id)
      expect(h.meta.limitReset).toBeTruthy()
      expect(h.meta.resumeAtReset).toBe(false)
      // Past the reset: nothing is typed.
      await Bun.sleep(3500)
      expect(asked(l.agentSessionId).filter((m) => m.includes(RESET))).toEqual([])
      // Asked to, it goes on: the reset is behind it, so at once.
      expect((await arco("resume", l.id, "--at-reset")).session.meta.resumeAtReset).toBe(true)
      await waitFor(async () => asked(l.agentSessionId).filter((m) => m.includes(RESET)).length === 1)

      // Scheduled, then cancelled.
      await arco("send", l.id, "go on [limit try again in 30 seconds]")
      await waitFor(async () => (await session(l.id))?.meta.limitReset?.at > Date.now() + 10_000)
      expect((await arco("resume", l.id, "--at-reset")).session.meta.resumeAtReset).toBe(true)
      expect((await arco("resume", l.id, "--cancel")).session.meta.resumeAtReset).toBe(false)

      // A limit message with no reset in it: --at-reset says so, and a plain resume goes on now.
      await arco("send", l.id, "go on [limit and that is all]")
      await waitFor(async () => {
        const x = await session(l.id)
        return x?.meta.blocker === "usage limit" && x.meta.limitReset === null
      })
      const r = await run("resume", l.id, "--at-reset")
      expect(r.code).toBe(1)
      expect(r.err).toContain("reset_unknown")
      await arco("resume", l.id)
      await waitFor(async () => asked(l.agentSessionId).filter((m) => m.includes(RESET)).length === 2)
    } finally {
      rmSync(config, { force: true })
    }
  },
  90000,
)

test.skipIf(!canRun)(
  "limited again right after arco resumed it, it waits for a person",
  async () => {
    const limitFile = path.join(tmp, "claude", "fake-limit")
    writeFileSync(limitFile, "try again in 2 seconds")
    try {
      const l = (await arco("new", "--agent", "claude", "--no-worktree", "--title", "still limited", "write four.txt"))
        .session
      // arco resumes it after the reset, and it hits the limit again at once.
      await waitFor(async () => events(l.id).some((e) => e.type === "limit" && (e.data as any).again === true))
      expect((await session(l.id)).meta.resumeAtReset).toBe(false)
      expect(asked(l.agentSessionId).filter((m) => m.includes(RESET)).length).toBe(1)
    } finally {
      rmSync(limitFile, { force: true })
    }
  },
  60000,
)

test.skipIf(!canRun)(
  "a session's own settings win over the defaults",
  async () => {
    try {
      // Off for every session; on for this one, while it's limited: it goes on at the reset.
      expect((await arco("settings", "sessions", "--resume-at-reset", "off")).sessions.resumeAtLimitReset).toBe(false)
      const l = (
        await arco(
          "new",
          "--agent",
          "claude",
          "--no-worktree",
          "--title",
          "own settings",
          "write five.txt [limit try again in 3 seconds]",
        )
      ).session
      expect((await held(l.id)).meta.resumeAtReset).toBe(false)
      const set = await arco("settings", "session", l.id, "--resume-at-reset", "on")
      expect(set.prefs.resumeAtLimitReset).toEqual({ on: true, own: true })
      await waitFor(async () => asked(l.agentSessionId).some((m) => m.includes(RESET)))
      expect(
        (await arco("settings", "session", l.id, "--resume-at-reset", "default")).prefs.resumeAtLimitReset,
      ).toEqual({ on: false, own: false })

      // Not continued after a restart, by its own choice; another one still is.
      const other = (
        await arco("new", "--agent", "claude", "--no-worktree", "--title", "default settings", "write six.txt")
      ).session
      await waitFor(
        async () => (await session(l.id))?.status === "waiting" && (await session(other.id))?.status === "waiting",
      )
      await arco("settings", "session", l.id, "--continue-after-restart", "off")
      const r = await arco("daemon", "restart")
      expect(r.detached.map((x: any) => x.id)).toEqual([l.id])
      expect(r.detached[0].meta.notContinued).toBe("continuing after a restart is turned off for it")
      expect(r.continued.map((x: any) => x.id)).toContain(other.id)
    } finally {
      rmSync(config, { force: true })
    }
  },
  90000,
)
