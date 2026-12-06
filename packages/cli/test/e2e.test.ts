/**
 * End-to-end: a real daemon, real PTYs, real git worktrees, and `arco attach` driven through a PTY.
 * Isolated by ARCO_HOME and ARCO_SOCKET, so it never touches a real arco install.
 */
import { afterAll, beforeAll, expect, test } from "bun:test"
import path from "node:path"
import os from "node:os"
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs"
import { removeWhenFree } from "../../core/test/support/cleanup.ts"

const MAIN = path.resolve(import.meta.dir, "../src/main.ts")
const tmp = mkdtempSync(path.join(os.tmpdir(), "arco-e2e-"))
const home = path.join(tmp, "home")
const repo = path.join(tmp, "demo")
const socket = process.platform === "win32" ? `\\\\.\\pipe\\arco-e2e-${process.pid}` : path.join(tmp, "arcod.sock")
// Agent record stores point at empty dirs, so agents running on this machine never show up here.
const env = {
  ...process.env,
  ARCO_HOME: home,
  // Skills of the machine's own stay out of it (Claude launches link them).
  ARCO_AGENTS_DIR: path.join(home, "agents"),
  ARCO_GEMINI_HOME: path.join(tmp, "gemini"),
  ARCO_SOCKET: socket,
  ARCO_SELF: JSON.stringify([process.execPath, MAIN]),
  CLAUDE_CONFIG_DIR: path.join(tmp, "claude"),
  CODEX_HOME: path.join(tmp, "codex"),
  XDG_DATA_HOME: path.join(tmp, "xdg"),
}

async function arco(...args: string[]): Promise<any> {
  const p = Bun.spawn([process.execPath, MAIN, ...args, "--json"], { env, cwd: repo, stdout: "pipe", stderr: "pipe" })
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  if (code !== 0) throw new Error(`arco ${args.join(" ")} exited ${code}: ${err}`)
  return out.trim() ? JSON.parse(out) : null
}

async function git(...args: string[]) {
  const p = Bun.spawn(["git", ...args], { cwd: repo, stdout: "pipe", stderr: "pipe" })
  await p.exited
}

/** Poll until fn gives something. A throw counts as "not yet" (on Windows a file being written is locked). */
async function waitFor<T>(fn: () => Promise<T | undefined | false>, ms = 15000): Promise<T> {
  const end = Date.now() + ms
  let last: unknown = null
  while (Date.now() < end) {
    try {
      const v = await fn()
      if (v) return v
    } catch (e) {
      last = e
    }
    await Bun.sleep(150)
  }
  throw new Error(`timed out${last ? `; last error: ${(last as Error).message ?? last}` : ""}`)
}

/** Run `arco attach` inside a PTY, like a user in a terminal would. */
function ptyAttach(id: string) {
  let output = ""
  const proc = Bun.spawn([process.execPath, MAIN, "attach", id], {
    env,
    cwd: repo,
    terminal: { cols: 100, rows: 30, data: (_t, d) => (output += new TextDecoder().decode(d)) },
  })
  return {
    proc,
    get output() {
      return output
    },
    write: (s: string) => proc.terminal!.write(s),
  }
}

const shellLine = (cmd: string) => cmd + "\r"

beforeAll(async () => {
  const { mkdirSync } = await import("node:fs")
  mkdirSync(repo, { recursive: true })
  await git("init", "-b", "main")
  await git("config", "user.email", "t@example.com")
  await git("config", "user.name", "t")
  writeFileSync(path.join(repo, "shared.txt"), "line one\nline two\nline three\n")
  writeFileSync(path.join(repo, "a.txt"), "a\n")
  await git("add", "-A")
  await git("commit", "-m", "init")
}, 30000)

afterAll(async () => {
  try {
    await arco("daemon", "stop")
  } catch {}
  await Bun.sleep(500)
  await removeWhenFree(tmp)
}, 30000)

let s1: any
let s2: any

test("daemon autostarts and creates sessions in separate worktrees", async () => {
  s1 = (await arco("new", "--agent", "shell", "--worktree", "--title", "edit shared one")).session
  s2 = (await arco("new", "--agent", "shell", "--worktree", "--title", "edit shared two")).session
  expect(s1.worktreePath).not.toBe(s2.worktreePath)
  expect(s1.branch).toBe("arco/edit-shared-one")
  expect(existsSync(path.join(s1.worktreePath, "shared.txt"))).toBe(true)
  const { sessions } = await arco("ls")
  expect(sessions.length).toBe(2)
  await waitFor(async () => (await arco("ls")).sessions.every((s: any) => s.status === "waiting"))
  // The first output byte can arrive before the shell reads input; wait for its prompt on screen.
  const promptRe = process.platform === "win32" ? /PS [A-Z]:\\.*>/ : /[$#] ?$/m
  const { ArcoClient } = await import("@arco/core")
  Object.assign(process.env, { ARCO_HOME: home, ARCO_SOCKET: socket })
  const c = await ArcoClient.connect({ autostart: false })
  for (const s of [s1, s2])
    await waitFor(async () => promptRe.test((await c.request("session.screen", { id: s.id })).text), 20000)
  c.close()
}, 45000)

test("send types into the session's PTY", async () => {
  const cmd =
    process.platform === "win32"
      ? `Set-Content -Path shared.txt -Value "line one","CHANGED BY ONE","line three"`
      : `printf 'line one\\nCHANGED BY ONE\\nline three\\n' > shared.txt`
  await arco("send", s1.id, cmd)
  await waitFor(async () => readFileSync(path.join(s1.worktreePath, "shared.txt"), "utf8").includes("CHANGED BY ONE"))
  const cmd2 =
    process.platform === "win32"
      ? `Set-Content -Path shared.txt -Value "line one","CHANGED BY TWO","line three"; Set-Content -Path new.txt -Value "untracked"`
      : `printf 'line one\\nCHANGED BY TWO\\nline three\\n' > shared.txt; echo untracked > new.txt`
  await arco("send", s2.id, cmd2)
  await waitFor(async () => existsSync(path.join(s2.worktreePath, "new.txt")))
}, 30000)

test("diff includes uncommitted and untracked changes without touching the index", async () => {
  const d = await arco("diff", s2.id)
  const files = d.files.map((f: any) => f.path).sort()
  expect(files).toEqual(["new.txt", "shared.txt"])
  expect(d.patch).toContain("CHANGED BY TWO")
  const status = Bun.spawnSync(["git", "status", "--porcelain"], { cwd: s2.worktreePath }).stdout.toString()
  expect(status).toContain("?? new.txt") // still untracked: the real index was not modified
})

test("conflicts: overlap detected and merge conflict predicted exactly", async () => {
  const { reports } = await arco("conflicts")
  const r = reports[0]
  expect(r.overlaps.map((o: any) => o.path)).toContain("shared.txt")
  expect(r.conflicts.length).toBe(1)
  expect(r.conflicts[0].files).toEqual(["shared.txt"])
}, 30000)

test("attach from two terminals at once; both mirror the same session; Ctrl+] detaches", async () => {
  const t1 = ptyAttach(s1.id)
  const t2 = ptyAttach(s1.id)
  await waitFor(async () => t1.output.length > 0 && t2.output.length > 0)
  await Bun.sleep(800)
  t1.write(
    shellLine("echo attach-marker-$((6*7))".replace("$((6*7))", process.platform === "win32" ? "$(6*7)" : "$((6*7))")),
  )
  await waitFor(async () => t1.output.includes("attach-marker-42") && t2.output.includes("attach-marker-42"))
  const listed = (await arco("ls")).sessions.find((s: any) => s.id === s1.id)
  expect(listed.attached).toBe(2)
  t1.write("\x1d")
  expect(await t1.proc.exited).toBe(0)
  expect(t1.output).toContain("Detached")
  t2.write("\x1d")
  await t2.proc.exited
  const after = (await arco("ls")).sessions.find((s: any) => s.id === s1.id)
  expect(after.status).toBe("waiting") // the process kept running after both detached
  expect(after.attached).toBe(0)
}, 30000)

test("a late attach sees the current screen (snapshot), not an empty terminal", async () => {
  const t = ptyAttach(s1.id)
  await waitFor(async () => t.output.includes("attach-marker-42"))
  t.write("\x1d")
  await t.proc.exited
}, 20000)

test("daemon restart: running sessions continue in the new daemon, or wait to be resumed when that's off", async () => {
  const running = (await arco("ls")).sessions
    .filter((s: any) => s.pid !== null)
    .map((s: any) => s.id)
    .sort()
  expect(running).toContain(s1.id)
  // Stopping says which agents were running and stopped with it, and that they continue.
  const stop = await arco("daemon", "stop")
  expect(stop.stopped).toBe(true)
  expect(stop.continueOnStart).toBe(true)
  expect(stop.sessions.map((s: any) => s.id).sort()).toEqual(running)
  const one = stop.sessions.find((s: any) => s.id === s1.id)
  expect([one.agent, one.title, one.repoPath]).toEqual([s1.agent, s1.title, s1.repoPath])
  // The next command starts a fresh daemon, which starts them again (a shell: a new one, same folder).
  await waitFor(async () => {
    const { sessions } = await arco("ls")
    return running.every((id: string) => {
      const s = sessions.find((x: any) => x.id === id)
      return s?.status === "waiting" && s.pid !== null
    })
  })

  // Turned off, a restart leaves them detached, saying why, until resumed.
  const config = path.join(home, "config.toml")
  writeFileSync(config, "[sessions]\ncontinueAfterRestart = false\n")
  try {
    const r = await arco("daemon", "restart")
    expect(r.before.stopped.map((s: any) => s.id).sort()).toEqual(running)
    expect(r.continued).toEqual([])
    expect(r.detached.map((s: any) => s.id).sort()).toEqual(running)
    expect(r.detached[0].meta.notContinued).toContain("turned off")
  } finally {
    rmSync(config, { force: true })
  }
  await arco("resume", s1.id)
  await waitFor(async () => (await arco("ls")).sessions.find((s: any) => s.id === s1.id)?.status === "waiting")
}, 60000)

test("an attached terminal follows its session through a daemon restart", async () => {
  const t = ptyAttach(s1.id)
  await waitFor(async () => t.output.length > 0)
  await Bun.sleep(800)
  const r = await arco("daemon", "restart")
  expect(r.continued.map((s: any) => s.id)).toContain(s1.id)
  await waitFor(async () => t.output.includes("the arco daemon is restarting"))
  // Typing reaches the session's new shell once attached again; until it's up, ask again.
  const line = shellLine(process.platform === "win32" ? "echo after-restart-$(7*11)" : "echo after-restart-$((7*11))")
  await waitFor(async () => {
    t.write(line)
    await Bun.sleep(800)
    return t.output.includes("after-restart-77")
  }, 30000)
  t.write("\x1d")
  expect(await t.proc.exited).toBe(0)
}, 60000)

test("Ctrl+] detaches when it arrives together with what was typed just before it, which still reaches the session", async () => {
  const t = ptyAttach(s1.id)
  await waitFor(async () => t.output.length > 0)
  await Bun.sleep(500)
  // One write: the line and the detach key reach attach in the same read.
  t.write(shellLine("echo together > together.txt") + "\x1d")
  expect(await t.proc.exited).toBe(0)
  expect(t.output).toContain("Detached from")
  await waitFor(async () => existsSync(path.join(s1.worktreePath, "together.txt")))
}, 30000)

test("Ctrl+] detaches after the session asks the terminal for Windows' key records (win32-input-mode)", async () => {
  const t = ptyAttach(s1.id)
  await waitFor(async () => t.output.length > 0)
  await Bun.sleep(500)
  // A Windows console asks for it as it starts; from then on Windows sends Ctrl+] as a key record.
  t.write(
    shellLine(process.platform === "win32" ? 'Write-Host -NoNewline "$([char]27)[?9001h"' : "printf '\\033[?9001h'"),
  )
  await Bun.sleep(1500)
  t.write("\x1d")
  expect(await t.proc.exited).toBe(0)
  expect(t.output).toContain("Detached from")
}, 30000)

test("an attached terminal leaves when the daemon is stopped, saying its session continues", async () => {
  const t = ptyAttach(s1.id)
  await waitFor(async () => t.output.length > 0)
  await Bun.sleep(500)
  await arco("daemon", "stop")
  expect(await t.proc.exited).toBe(0)
  expect(t.output).toContain("was stopped")
}, 30000)

test("rm removes the worktree and branch", async () => {
  await arco("rm", s2.id, "--delete-branch")
  expect(existsSync(s2.worktreePath)).toBe(false)
  const branches = Bun.spawnSync(["git", "branch", "--list", "arco/*"], { cwd: repo }).stdout.toString()
  expect(branches).not.toContain("edit-shared-two")
}, 20000)
