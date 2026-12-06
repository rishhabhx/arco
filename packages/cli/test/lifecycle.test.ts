/**
 * Putting work away: snoozing a session (quiet until a time, woken early when it needs you), and
 * arco clean (the worktrees of finished work go; ones with uncommitted changes stay). Shell
 * sessions in real worktrees for clean; a stand-in Claude Code (fake-claude.cjs) for snooze.
 */
import { afterAll, beforeAll, expect, test } from "bun:test"
import path from "node:path"
import os from "node:os"
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { removeWhenFree } from "../../core/test/support/cleanup.ts"
import { envWithBin } from "./env.ts"

const MAIN = path.resolve(import.meta.dir, "../src/main.ts")
const tmp = mkdtempSync(path.join(os.tmpdir(), "arco-life-"))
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
  ARCO_SOCKET: win ? `\\\\.\\pipe\\arco-life-${process.pid}` : path.join(tmp, "s.sock"),
  ARCO_SELF: JSON.stringify([process.execPath, MAIN]),
  ARCO_WATCH: "0",
  CLAUDE_CONFIG_DIR: path.join(tmp, "claude"),
  ARCO_NOTIFY_LOG: noticeLog,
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
const shown = (id: string): { kinds: string[] }[] =>
  existsSync(noticeLog)
    ? readFileSync(noticeLog, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l))
        .filter((n) => n.ids.includes(id))
    : []

beforeAll(() => {
  mkdirSync(repo, { recursive: true })
  git(repo, "init", "-q", "-b", "main")
  git(repo, "config", "user.email", "t@example.com")
  git(repo, "config", "user.name", "t")
  writeFileSync(path.join(repo, "a.txt"), "a\n")
  writeFileSync(path.join(repo, ".gitignore"), "build/\n")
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
  "clean removes finished work's worktrees and keeps any with uncommitted changes",
  async () => {
    const mk = async (title: string) => (await arco("new", "--agent", "shell", "--worktree", "--title", title)).session
    const done = await mk("done and clean")
    const dirty = await mk("done but dirty")
    const merged = await mk("merged branch")
    const open = await mk("still open")
    // Ignored build output doesn't count as a change.
    mkdirSync(path.join(done.worktreePath, "build"), { recursive: true })
    writeFileSync(path.join(done.worktreePath, "build", "out.bin"), "x".repeat(100_000))
    writeFileSync(path.join(dirty.worktreePath, "notes.txt"), "not committed\n")
    writeFileSync(path.join(merged.worktreePath, "feature.txt"), "feature\n")
    git(merged.worktreePath, "add", "-A")
    git(merged.worktreePath, "-c", "user.email=t@e", "-c", "user.name=t", "commit", "-qm", "feature")
    git(repo, "merge", "-q", "--no-edit", merged.branch)
    for (const s of [done, dirty, merged, open]) await arco("stop", s.id)
    await waitFor(async () => (await arco("ls")).sessions.every((s: any) => s.pid === null))
    await arco("done", done.id)
    await arco("done", dirty.id)

    const plan = await arco("clean", "--dry-run")
    expect(plan.dryRun).toBe(true)
    expect(plan.go.map((g: any) => [g.id, g.why, g.deleteBranch]).sort()).toEqual(
      [
        [done.id, "marked done", false],
        [merged.id, "its branch was merged", true],
      ].sort(),
    )
    expect(plan.keep).toEqual([
      { id: dirty.id, title: dirty.title, path: dirty.worktreePath, why: "1 file has uncommitted changes" },
    ])
    expect(plan.bytes).toBeGreaterThan(100_000)
    expect(existsSync(done.worktreePath)).toBe(true)

    const r = await arco("clean")
    expect(r.go.length).toBe(2)
    await waitFor(async () => !existsSync(done.worktreePath) && !existsSync(merged.worktreePath))
    const left = (await arco("ls")).sessions.map((s: any) => s.id)
    expect(left).not.toContain(done.id)
    expect(left).not.toContain(merged.id)
    expect(left).toEqual(expect.arrayContaining([dirty.id, open.id]))
    // A branch goes only when merged; the other keeps every commit it has.
    const branches = git(repo, "branch", "--list", "arco/*")
    expect(branches).toContain(done.branch)
    expect(branches).not.toContain(merged.branch)
    expect(existsSync(path.join(dirty.worktreePath, "notes.txt"))).toBe(true)
  },
  60000,
)

test.skipIf(!canRun)(
  "a snoozed session is quiet until it needs you, which ends the snooze",
  async () => {
    const s = (await arco("new", "--agent", "claude", "--no-worktree", "--title", "snooze me", "write one.txt")).session
    await waitFor(async () => shown(s.id).some((n) => n.kinds.includes("finished")))
    const z = await arco("snooze", s.id, "--for", "2h")
    expect(z.session.meta.snoozedUntil).toBeGreaterThan(Date.now() + 7_000_000)
    const before = shown(s.id).length
    // A finished turn while snoozed: no notification.
    await arco("send", s.id, "write two.txt")
    await waitFor(async () => existsSync(path.join(repo, "two.txt")))
    await waitFor(async () => (await session(s.id))?.status === "waiting")
    await Bun.sleep(2500)
    expect(shown(s.id).length).toBe(before)
    expect((await session(s.id)).meta.snoozedUntil).toBeGreaterThan(Date.now())
    // A failure needs the user: the snooze ends, and they hear of it.
    await arco("send", s.id, "check [badkey]")
    await waitFor(async () => (await session(s.id))?.meta.snoozedUntil === null)
    await waitFor(async () => shown(s.id).some((n) => n.kinds.includes("failed")))
  },
  60000,
)

test.skipIf(!canRun)(
  "snoozes end at their time, by hand, and read times as people write them",
  async () => {
    const s = (await arco("new", "--agent", "shell", "--no-worktree", "--title", "short nap")).session
    expect((await arco("snooze", s.id, "--until", "5pm")).session.meta.snoozedUntil).toBeGreaterThan(Date.now())
    expect((await arco("snooze", s.id, "--off")).session.meta.snoozedUntil).toBeNull()
    expect((await run("snooze", s.id, "--until", "whenever")).code).toBe(2)
    // A second and a half: back by itself.
    await arco("snooze", s.id, "--for", "0.025m")
    await waitFor(async () => (await session(s.id))?.meta.snoozedUntil === null, 10000)
  },
  30000,
)
