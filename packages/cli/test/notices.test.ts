/**
 * Telling the user when an agent needs them, and keeping the computer awake while agents work,
 * with a stand-in Claude Code (fake-claude.cjs) that runs the real hooks. Desktop notifications go
 * to a file instead (ARCO_NOTIFY_LOG); the phone topic and the webhook are a local server.
 */
import { afterAll, beforeAll, expect, test } from "bun:test"
import path from "node:path"
import os from "node:os"
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { removeWhenFree } from "../../core/test/support/cleanup.ts"
import { envWithBin } from "./env.ts"

const MAIN = path.resolve(import.meta.dir, "../src/main.ts")
const tmp = mkdtempSync(path.join(os.tmpdir(), "arco-notices-"))
const repo = path.join(tmp, "proj")
const fakeBin = path.join(tmp, "bin")
const noticeLog = path.join(tmp, "notices.jsonl")
const win = process.platform === "win32"
const canRun = Boolean(Bun.which("node")) && (!win || Boolean(Bun.which("bash")))

const env = {
  ...envWithBin(fakeBin),
  ARCO_HOME: path.join(tmp, "home"),
  ARCO_AGENTS_DIR: path.join(tmp, "agents"),
  ARCO_GEMINI_HOME: path.join(tmp, "gemini"),
  ARCO_SOCKET: win ? `\\\\.\\pipe\\arco-notices-${process.pid}` : path.join(tmp, "s.sock"),
  ARCO_SELF: JSON.stringify([process.execPath, MAIN]),
  ARCO_WATCH: "0",
  CLAUDE_CONFIG_DIR: path.join(tmp, "claude"),
  ARCO_NOTIFY_LOG: noticeLog,
  ARCO_AWAKE_GRACE_MS: "500",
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
const git = (cwd: string, ...a: string[]) =>
  Bun.spawnSync(["git", ...a], { cwd, stdout: "pipe" })
    .stdout.toString()
    .trim()
/** What would have been shown, one notification per line. */
const shown = (): { title: string; body: string; kinds: string[]; ids: string[] }[] =>
  existsSync(noticeLog)
    ? readFileSync(noticeLog, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : []
const about = (id: string) => shown().filter((n) => n.ids.includes(id))
const session = async (id: string) => (await arco("ls")).sessions.find((s: any) => s.id === id)

// The phone topic and the webhook: whatever arrives.
const received: { path: string; title: string | null; body: string }[] = []
const server = Bun.serve({
  port: 0,
  async fetch(req) {
    received.push({ path: new URL(req.url).pathname, title: req.headers.get("title"), body: await req.text() })
    return new Response("ok")
  },
})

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
  server.stop(true)
  await run("daemon", "stop")
  await Bun.sleep(500)
  await removeWhenFree(tmp)
}, 30000)

test.skipIf(!canRun)(
  "a finished turn, a usage limit and a failure each tell the user once",
  async () => {
    const s = (await arco("new", "--agent", "claude", "--no-worktree", "--title", "notify me", "write one.txt")).session
    const finished = await waitFor(async () => about(s.id).find((n) => n.kinds.includes("finished")))
    expect(finished.title).toBe("arco · claude finished its turn")
    expect(finished.body).toBe("notify me (proj)")

    await arco("send", s.id, "go on [limit try again in 30 minutes]")
    const limit = await waitFor(async () => about(s.id).find((n) => n.kinds.includes("limit")))
    expect(limit.title).toMatch(/^arco · claude hit its usage limit; goes on at /)

    const f = (await arco("new", "--agent", "claude", "--no-worktree", "--title", "bad key", "check [badkey]")).session
    const failed = await waitFor(async () => about(f.id).find((n) => n.kinds.includes("failed")))
    expect(failed.title).toBe("arco · claude failed")
    // Each once: no news is sent twice.
    await Bun.sleep(2500)
    expect(about(f.id).filter((n) => n.kinds.includes("failed")).length).toBe(1)
  },
  60000,
)

test.skipIf(!canRun)(
  "a session that's set not to notify doesn't",
  async () => {
    const s = (await arco("new", "--agent", "claude", "--no-worktree", "--title", "quiet one", "write two.txt")).session
    await waitFor(async () => about(s.id).length > 0)
    expect((await arco("settings", "session", s.id, "--notify", "off")).prefs.notify).toEqual({ on: false, own: true })
    const before = about(s.id).length
    await arco("send", s.id, "write three.txt")
    await waitFor(async () => existsSync(path.join(repo, "three.txt")))
    await waitFor(async () => (await session(s.id))?.status === "waiting")
    await Bun.sleep(2500)
    expect(about(s.id).length).toBe(before)
  },
  60000,
)

test.skipIf(!canRun)(
  "a test notification reaches the phone topic and the webhook the user set",
  async () => {
    const base = `http://localhost:${server.port}`
    const set = await arco(
      "settings",
      "notify",
      "--ntfy",
      `${base}/my-topic`,
      "--webhook",
      `${base}/hook`,
      "--finished",
      "off",
    )
    expect(set.notify).toMatchObject({ ntfy: `${base}/my-topic`, webhook: `${base}/hook`, finished: false })
    const r = await arco("settings", "notify", "--test")
    expect(r.test).toEqual({ desktop: true, ntfy: "sent", webhook: "sent" })
    const topic = received.find((x) => x.path === "/my-topic")!
    expect(topic.title).toBe("arco ? arco can reach you here")
    expect(topic.body).toBe("a test notification")
    const hook = JSON.parse(received.find((x) => x.path === "/hook")!.body)
    expect(hook.notices[0]).toMatchObject({ kind: "approval", text: "arco can reach you here" })
    // Bad values are refused, not saved.
    expect((await run("settings", "notify", "--ntfy", "not a url")).code).toBe(2)
    await arco("settings", "notify", "--ntfy", "off", "--webhook", "off", "--finished", "on")
  },
  30000,
)

test.skipIf(!canRun)(
  "the computer is held awake while an agent works, and let go after",
  async () => {
    const s = (
      await arco(
        "new",
        "--agent",
        "claude",
        "--no-worktree",
        "--title",
        "long one",
        "take your time, then write four.txt",
      )
    ).session
    await waitFor(async () => (await session(s.id))?.status === "working")
    const during = (await arco("daemon", "status")).awake
    // Windows and macOS always have a way; Linux needs logind's systemd-inhibit.
    if (win || process.platform === "darwin") expect(during).toMatchObject({ held: true })
    else expect(during.held || Boolean(during.error) || !Bun.which("systemd-inhibit")).toBe(true)
    await waitFor(async () => (await session(s.id))?.status === "waiting", 30000)
    await waitFor(async () => (await arco("daemon", "status")).awake.held === false, 10000)

    // Off in the settings: never held.
    await arco("settings", "power", "--keep-awake", "off")
    await arco("send", s.id, "take your time, then write five.txt")
    await waitFor(async () => (await session(s.id))?.status === "working")
    await Bun.sleep(2500)
    expect((await arco("daemon", "status")).awake.held).toBe(false)
    await arco("settings", "power", "--keep-awake", "on")
  },
  60000,
)
