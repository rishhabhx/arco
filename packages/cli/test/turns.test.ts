/**
 * A checkpoint at each turn's end: what each turn changed, and the files back as they were after a
 * turn (undoable, refused mid-turn, the git index left alone). A stand-in Claude Code
 * (fake-claude.cjs) writes the files its prompts name and reports its turns through the hooks.
 */
import { afterAll, beforeAll, expect, test } from "bun:test"
import path from "node:path"
import os from "node:os"
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { removeWhenFree } from "../../core/test/support/cleanup.ts"
import { envWithBin } from "./env.ts"

const MAIN = path.resolve(import.meta.dir, "../src/main.ts")
const tmp = mkdtempSync(path.join(os.tmpdir(), "arco-turns-"))
const repo = path.join(tmp, "proj")
const fakeBin = path.join(tmp, "bin")
const win = process.platform === "win32"
const canRun = Boolean(Bun.which("node")) && (!win || Boolean(Bun.which("bash")))

const env = {
  ...envWithBin(fakeBin),
  ARCO_HOME: path.join(tmp, "home"),
  ARCO_AGENTS_DIR: path.join(tmp, "agents"),
  ARCO_GEMINI_HOME: path.join(tmp, "gemini"),
  ARCO_SOCKET: win ? `\\\\.\\pipe\\arco-turns-${process.pid}` : path.join(tmp, "s.sock"),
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
const turnsOf = async (id: string) =>
  (await arco("turns", id)).turns as { n: number; files: number | null; note: string | null }[]
function asked(agentSessionId: string): string {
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
  return out.join("\n")
}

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

let s: any

test.skipIf(!canRun)(
  "each turn's end is a checkpoint, and says what that turn changed",
  async () => {
    s = (await arco("new", "--agent", "claude", "--worktree", "--title", "turns", "write one.txt")).session
    await waitFor(async () => (await turnsOf(s.id)).length === 2)
    await waitFor(async () => (await session(s.id))?.status === "waiting")
    await arco("send", s.id, "write two.txt")
    const turns = await waitFor(async () => {
      const t = await turnsOf(s.id)
      return t.length === 3 ? t : null
    })
    expect(turns.map((t) => [t.n, t.files])).toEqual([
      [0, null],
      [1, 1],
      [2, 1],
    ])
    expect(turns[0]!.note).toBe("as the agent found the files")
    const two = await arco("turns", s.id, "2")
    expect(two.files.map((f: any) => [f.status, f.path])).toEqual([["A", "two.txt"]])
    expect(two.patch).toContain("+two.txt")
  },
  60000,
)

test.skipIf(!canRun)(
  "rewinding puts the files back, tells the agent, leaves the index alone, and can be undone",
  async () => {
    const wt = s.worktreePath
    // Something the user staged stays staged.
    git(wt, "add", "one.txt")
    const r = await arco("rewind", s.id, "1")
    expect(r).toMatchObject({ to: 1, deleted: ["two.txt"], restored: [], saved: 3, told: true })
    expect(existsSync(path.join(wt, "two.txt"))).toBe(false)
    expect(existsSync(path.join(wt, "one.txt"))).toBe(true)
    expect(git(wt, "diff", "--cached", "--name-only")).toBe("one.txt")
    await waitFor(async () => asked(s.agentSessionId).includes("back to how they were after turn 1"))
    expect((await turnsOf(s.id)).find((t) => t.n === 3)?.note).toBe("before going back to turn 1")

    await waitFor(async () => (await session(s.id))?.status === "waiting")
    const undo = await arco("rewind", s.id, "3", "--quiet")
    expect(undo).toMatchObject({ to: 3, told: false })
    // As git checks files out here (with core.autocrlf, CRLF on Windows).
    expect(readFileSync(path.join(wt, "two.txt"), "utf8").replace(/\r/g, "")).toBe("two.txt\n")
  },
  60000,
)

test.skipIf(!canRun)(
  "mid-turn, a rewind is refused before any file changes",
  async () => {
    await waitFor(async () => (await session(s.id))?.status === "waiting")
    await arco("send", s.id, "take your time, then write three.txt")
    await waitFor(async () => (await session(s.id))?.status === "working")
    const r = await run("rewind", s.id, "0")
    expect(r.code).toBe(1)
    expect(r.err).toContain("busy")
    expect(existsSync(path.join(s.worktreePath, "one.txt"))).toBe(true)
    expect((await run("rewind", s.id, "99")).code).toBe(1)
  },
  60000,
)
