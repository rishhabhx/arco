/**
 * Schedules in a saved project's arco.toml start on time: a stand-in Claude Code (fake-claude.cjs)
 * writes the file the scheduled prompt names. arco checks every 300 ms here, and the state that
 * says when each was first seen is written by the test so one is due at once.
 */
import { afterAll, beforeAll, expect, test } from "bun:test"
import path from "node:path"
import os from "node:os"
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { removeWhenFree } from "../../core/test/support/cleanup.ts"
import { envWithBin } from "./env.ts"

const MAIN = path.resolve(import.meta.dir, "../src/main.ts")
const tmp = mkdtempSync(path.join(os.tmpdir(), "arco-sched-"))
const home = path.join(tmp, "home")
const repo = path.join(tmp, "proj")
const loose = path.join(tmp, "loose")
const fakeBin = path.join(tmp, "bin")
const win = process.platform === "win32"
const canRun = Boolean(Bun.which("node")) && (!win || Boolean(Bun.which("bash")))

const env = {
  ...envWithBin(fakeBin),
  ARCO_HOME: home,
  ARCO_AGENTS_DIR: path.join(tmp, "agents"),
  ARCO_GEMINI_HOME: path.join(tmp, "gemini"),
  ARCO_SOCKET: win ? `\\\\.\\pipe\\arco-sched-${process.pid}` : path.join(tmp, "s.sock"),
  ARCO_SELF: JSON.stringify([process.execPath, MAIN]),
  ARCO_WATCH: "0",
  CLAUDE_CONFIG_DIR: path.join(tmp, "claude"),
  ARCO_SCHEDULE_TICK_MS: "300",
}

async function run(cwd: string, ...args: string[]) {
  const p = Bun.spawn([process.execPath, MAIN, ...args, "--json"], { env, cwd, stdout: "pipe", stderr: "pipe" })
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  return { code, out: out.trim() ? JSON.parse(out) : null, err: err.trim() }
}
async function arco(cwd: string, ...args: string[]) {
  const r = await run(cwd, ...args)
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
const scheduled = async () => (await arco(repo, "ls")).sessions.filter((s: any) => s.meta.schedule === "tick")

function makeRepo(dir: string) {
  mkdirSync(dir, { recursive: true })
  git(dir, "init", "-q", "-b", "main")
  git(dir, "config", "user.email", "t@example.com")
  git(dir, "config", "user.name", "t")
  writeFileSync(
    path.join(dir, "arco.toml"),
    [
      "[[schedules]]",
      'name = "tick"',
      'every = "5m"',
      'prompt = "write sched.txt"',
      'agent = "claude"',
      "",
      "[[schedules]]",
      'name = "broken"',
      'every = "now and then"',
      'prompt = "x"',
      "",
    ].join("\n"),
  )
  git(dir, "add", "-A")
  git(dir, "commit", "-qm", "init")
}

beforeAll(() => {
  makeRepo(repo)
  makeRepo(loose)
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
  // Both first seen ten minutes ago: a 5-minute schedule is due.
  mkdirSync(home, { recursive: true })
  const seen = { seen: Date.now() - 10 * 60_000, last: null, started: null }
  writeFileSync(
    path.join(home, "schedules.json"),
    JSON.stringify({ [`${path.resolve(repo)}::tick`]: seen, [`${path.resolve(loose)}::tick`]: seen }),
  )
})

afterAll(async () => {
  await run(repo, "daemon", "stop")
  await Bun.sleep(500)
  await removeWhenFree(tmp)
}, 30000)

test.skipIf(!canRun)(
  "a due schedule in a saved project starts its prompt in a worktree, once",
  async () => {
    await arco(repo, "project", "add", repo)
    const [s] = await waitFor(async () => {
      const l = await scheduled()
      return l.length ? l : null
    })
    expect(s.title).toBe("tick (scheduled)")
    expect(s.branch).toBeTruthy()
    await waitFor(async () => existsSync(path.join(s.worktreePath, "sched.txt")))
    // Not due again for five minutes; and a repository that isn't a saved project never runs by itself.
    await Bun.sleep(1500)
    expect((await scheduled()).length).toBe(1)
    expect(
      JSON.parse(readFileSync(path.join(home, "schedules.json"), "utf8"))[`${path.resolve(loose)}::tick`].last,
    ).toBeNull()
  },
  60000,
)

test.skipIf(!canRun)(
  "schedules are listed with when they run next, mistakes included, and can run now",
  async () => {
    const { schedules } = await arco(repo, "schedules")
    const tick = schedules.find((s: any) => s.name === "tick" && path.resolve(s.repo) === path.resolve(repo))
    expect(tick).toMatchObject({ every: "5m", runs: "write sched.txt", watched: true, error: null })
    expect(tick.next - tick.last).toBe(5 * 60_000)
    expect(schedules.find((s: any) => s.name === "broken").error).toContain("every is")
    const r = await arco(repo, "schedules", "run", "tick")
    expect(r).toMatchObject({ name: "tick", kind: "session" })
    await waitFor(async () => (await scheduled()).length === 2)
    expect((await run(repo, "schedules", "run", "broken")).code).toBe(1)
  },
  60000,
)
