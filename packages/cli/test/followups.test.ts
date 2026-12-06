/**
 * Messages queued for an agent's next turns, and one task given to several agents at once, with a
 * stand-in Claude Code (fake-claude.cjs) that writes the files its prompts name.
 */
import { afterAll, beforeAll, expect, test } from "bun:test"
import path from "node:path"
import os from "node:os"
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { removeWhenFree } from "../../core/test/support/cleanup.ts"
import { envWithBin } from "./env.ts"

const MAIN = path.resolve(import.meta.dir, "../src/main.ts")
const tmp = mkdtempSync(path.join(os.tmpdir(), "arco-follow-"))
const repo = path.join(tmp, "proj")
const fakeBin = path.join(tmp, "bin")
const win = process.platform === "win32"
const canRun = Boolean(Bun.which("node")) && (!win || Boolean(Bun.which("bash")))

const env = {
  ...envWithBin(fakeBin),
  ARCO_HOME: path.join(tmp, "home"),
  ARCO_AGENTS_DIR: path.join(tmp, "agents"),
  ARCO_GEMINI_HOME: path.join(tmp, "gemini"),
  ARCO_SOCKET: win ? `\\\\.\\pipe\\arco-follow-${process.pid}` : path.join(tmp, "s.sock"),
  ARCO_SELF: JSON.stringify([process.execPath, MAIN]),
  ARCO_WATCH: "0",
  CLAUDE_CONFIG_DIR: path.join(tmp, "claude"),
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
const session = async (id: string) => (await arco("ls")).sessions.find((s: any) => s.id === id)

beforeAll(() => {
  mkdirSync(repo, { recursive: true })
  git(repo, "init", "-q", "-b", "main")
  git(repo, "config", "user.email", "t@example.com")
  git(repo, "config", "user.name", "t")
  writeFileSync(path.join(repo, "a.txt"), "a\n")
  // A script that leaves a mark where it ran.
  writeFileSync(
    path.join(repo, "arco.toml"),
    `[scripts]\nmark = "node -e \\"require('fs').writeFileSync('mark.txt', process.cwd())\\""\n`,
  )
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

let s: any

test.skipIf(!canRun)(
  "a message queued mid-turn goes in when the turn ends; one queued while it waits, at once",
  async () => {
    s = (await arco("new", "--agent", "claude", "--worktree", "--title", "queue", "take your time, then write one.txt"))
      .session
    const wt = s.worktreePath
    await waitFor(async () => (await session(s.id))?.status === "working")
    const q = await arco("queue", s.id, "write two.txt")
    expect(q).toEqual({ queue: ["write two.txt"], sent: false })
    expect((await session(s.id)).meta.queue).toEqual(["write two.txt"])
    await waitFor(async () => existsSync(path.join(wt, "two.txt")), 40000)
    expect(existsSync(path.join(wt, "one.txt"))).toBe(true)
    expect((await session(s.id)).meta.queue).toEqual([])

    await waitFor(async () => (await session(s.id))?.status === "waiting")
    expect(await arco("queue", s.id, "write three.txt")).toEqual({ queue: [], sent: true })
    await waitFor(async () => existsSync(path.join(wt, "three.txt")))
  },
  90000,
)

test.skipIf(!canRun)(
  "queued messages can be removed or cleared, and wait through a stop",
  async () => {
    const wt = s.worktreePath
    await waitFor(async () => (await session(s.id))?.status === "waiting")
    await arco("stop", s.id)
    await waitFor(async () => (await session(s.id))?.pid === null)
    await arco("queue", s.id, "write four.txt")
    await arco("queue", s.id, "write never.txt")
    expect((await arco("queue", s.id, "--rm", "2")).queue).toEqual(["write four.txt"])
    expect((await run("queue", s.id, "--rm", "5")).code).toBe(1)
    await arco("resume", s.id)
    await waitFor(async () => existsSync(path.join(wt, "four.txt")))
    await waitFor(async () => (await session(s.id))?.status === "waiting")
    await arco("stop", s.id)
    await waitFor(async () => (await session(s.id))?.pid === null)
    await arco("queue", s.id, "write five.txt")
    expect((await arco("queue", s.id, "--clear")).queue).toEqual([])
    expect(existsSync(path.join(wt, "never.txt"))).toBe(false)
  },
  90000,
)

test.skipIf(!canRun)(
  "one task, several agents: each in its own worktree",
  async () => {
    const r = await arco("new", "--agents", "claude,claude:haiku", "write same.txt")
    expect(r.sessions.length).toBe(2)
    const [a, b] = r.sessions
    expect(a.worktreePath).not.toBe(b.worktreePath)
    expect(a.branch).not.toBe(b.branch)
    expect([a.title, b.title]).toEqual(["write same.txt (claude)", "write same.txt (claude haiku)"])
    expect(b.meta.model).toBe("haiku")
    await waitFor(
      async () =>
        existsSync(path.join(a.worktreePath, "same.txt")) && existsSync(path.join(b.worktreePath, "same.txt")),
    )
    expect((await run("new", "--agents", "claude", "x")).code).toBe(2)
  },
  60000,
)

test.skipIf(!canRun)(
  "a project's scripts run in a session's worktree, as shell sessions under it",
  async () => {
    const list = await arco("scripts")
    expect(Object.keys(list.scripts)).toEqual(["mark"])
    const r = await arco("script", "mark", "--session", s.id)
    expect(r.session).toMatchObject({ agent: "shell", parentId: s.id, worktreePath: s.worktreePath })
    expect(r.session.title).toStartWith("mark: node -e")
    await waitFor(async () => existsSync(path.join(s.worktreePath, "mark.txt")))
    expect((await run("script", "nope")).err).toContain("not_found")
  },
  60000,
)

test.skipIf(!canRun)(
  "triage starts the user's own agent in arco's home with a read-first playbook",
  async () => {
    const r = await arco("triage", "the dashboard froze")
    const t = r.session
    expect(t.title).toBe("triage: the dashboard froze")
    expect(path.resolve(t.worktreePath)).toBe(path.resolve(env.ARCO_HOME))
    expect(t.prompt).toContain("misbehaved: the dashboard froze")
    expect(t.prompt).toContain("logs/daemon.log")
    expect(t.prompt).toContain("Change no file other than that draft")
    expect(t.prompt).toContain("don't post the issue anywhere")
  },
  30000,
)

test.skipIf(!canRun)(
  "with naming on, a cheap model names a new task and its branch",
  async () => {
    expect((await arco("settings", "naming", "--auto", "on")).naming).toMatchObject({
      auto: true,
      agent: "claude",
      model: "haiku",
    })
    try {
      const n = (
        await arco("new", "--agent", "claude", "--worktree", "the login test fails one run in five, make it reliable")
      ).session
      const named = await waitFor(async () => {
        const x = await session(n.id)
        return x?.title === "Fix the flaky login test" ? x : null
      })
      expect(named.branch).toBe("fix/flaky-login-test")
      expect(git(named.worktreePath, "rev-parse", "--abbrev-ref", "HEAD")).toBe("fix/flaky-login-test")
      // A title given is kept, and nothing is asked.
      const t = (await arco("new", "--agent", "claude", "--worktree", "--title", "my own title", "do something"))
        .session
      await Bun.sleep(2500)
      expect((await session(t.id)).title).toBe("my own title")
    } finally {
      await arco("settings", "naming", "--auto", "off")
    }
  },
  60000,
)
