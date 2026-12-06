/**
 * Warm worktrees: ignored build state is copied from the main checkout before the agent starts;
 * tracked, missing and out-of-repo entries are refused.
 */
import { afterAll, beforeAll, expect, test } from "bun:test"
import path from "node:path"
import os from "node:os"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { removeWhenFree } from "../../core/test/support/cleanup.ts"

const MAIN = path.resolve(import.meta.dir, "../src/main.ts")
const tmp = mkdtempSync(path.join(os.tmpdir(), "arco-warm-"))
const repo = path.join(tmp, "proj")
const env = {
  ...process.env,
  ARCO_HOME: path.join(tmp, "home"),
  // Skills of the machine's own stay out of it (Claude launches link them).
  ARCO_AGENTS_DIR: path.join(tmp, "agents"),
  ARCO_GEMINI_HOME: path.join(tmp, "gemini"),
  ARCO_SOCKET: process.platform === "win32" ? `\\\\.\\pipe\\arco-warm-${process.pid}` : path.join(tmp, "s.sock"),
  ARCO_SELF: JSON.stringify([process.execPath, MAIN]),
  ARCO_WATCH: "0",
}

async function arco(...args: string[]) {
  const p = Bun.spawn([process.execPath, MAIN, ...args, "--json"], { env, cwd: repo, stdout: "pipe", stderr: "pipe" })
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  if (code !== 0) throw new Error(`arco ${args.join(" ")} exited ${code}: ${err}`)
  return out.trim() ? JSON.parse(out) : null
}

beforeAll(() => {
  const git = (...a: string[]) => Bun.spawnSync(["git", ...a], { cwd: repo })
  mkdirSync(path.join(repo, "node_modules", "left-pad"), { recursive: true })
  mkdirSync(path.join(repo, "src"), { recursive: true })
  writeFileSync(path.join(repo, "node_modules", "left-pad", "index.js"), "module.exports = 1\n")
  writeFileSync(path.join(repo, "src", "app.ts"), "export {}\n")
  writeFileSync(path.join(repo, ".gitignore"), "node_modules/\n")
  writeFileSync(path.join(repo, "arco.toml"), `[worktree]\nwarm = ["node_modules", "src", "missing", "../outside"]\n`)
  git("init", "-q", "-b", "main")
  git("add", "-A")
  git("-c", "user.email=t@e", "-c", "user.name=t", "commit", "-qm", "init")
})

afterAll(async () => {
  try {
    await arco("daemon", "stop")
  } catch {}
  await Bun.sleep(400)
  await removeWhenFree(tmp)
}, 30000)

test("ignored build state is copied into a new worktree before the agent starts", async () => {
  const { session } = await arco("new", "--agent", "shell", "--worktree", "--title", "warm me")
  const end = Date.now() + 30000
  let s: any = session
  while (Date.now() < end && !s.meta.warmed) {
    await Bun.sleep(200)
    s = (await arco("ls")).sessions.find((x: any) => x.id === session.id)
  }
  const byEntry = Object.fromEntries((s.meta.warmed ?? []).map((r: any) => [r.entry, r]))
  expect(byEntry.node_modules.status).toBe("copied")
  expect(readFileSync(path.join(s.worktreePath, "node_modules", "left-pad", "index.js"), "utf8")).toBe(
    "module.exports = 1\n",
  )
  expect(byEntry.src).toMatchObject({ status: "skipped", note: "the worktree already has it" })
  expect(byEntry.missing).toMatchObject({ status: "skipped", note: "not in the main checkout" })
  expect(byEntry["../outside"]).toMatchObject({ status: "skipped", note: "must be a path inside the repository" })
  // The copy is the worktree's own: git still sees a clean tree.
  expect(Bun.spawnSync(["git", "status", "--porcelain"], { cwd: s.worktreePath }).stdout.toString().trim()).toBe("")
  // Then the agent (a shell here) starts.
  while (Date.now() < end && !["waiting", "working"].includes(s.status)) {
    await Bun.sleep(200)
    s = (await arco("ls")).sessions.find((x: any) => x.id === session.id)
  }
  expect(["waiting", "working"]).toContain(s.status)
  expect(existsSync(path.join(repo, "node_modules", "left-pad", "index.js"))).toBe(true)
}, 45000)
