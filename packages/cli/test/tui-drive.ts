/**
 * Drives the real dashboard inside a PTY against an isolated daemon and prints what a user would see.
 * Run: bun packages/cli/test/tui-drive.ts
 */
import path from "node:path"
import os from "node:os"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { Terminal } from "@xterm/headless"

const MAIN = path.resolve(import.meta.dir, "../src/main.ts")
const tmp = mkdtempSync(path.join(os.tmpdir(), "arco-tui-"))
const repo = path.join(tmp, "demo")
const env: Record<string, string> = {
  ...(process.env as Record<string, string>),
  ARCO_HOME: path.join(tmp, "home"),
  ARCO_SOCKET: process.platform === "win32" ? `\\\\.\\pipe\\arco-tui-${process.pid}` : path.join(tmp, "s.sock"),
  ARCO_SELF: JSON.stringify([process.execPath, MAIN]),
}
Object.assign(process.env, env)

mkdirSync(repo, { recursive: true })
const git = (...a: string[]) => Bun.spawnSync(["git", ...a], { cwd: repo, windowsHide: true })
git("init", "-q", "-b", "main")
writeFileSync(path.join(repo, "app.ts"), "export const answer = 1\nexport function hello() {\n  return 'hi'\n}\n")
git("add", "-A")
git("-c", "user.email=t@e", "-c", "user.name=t", "commit", "-qm", "init")

const { ArcoClient } = await import("@arco/core")
const c = await ArcoClient.connect({ client: "driver" })
const a = await c.request("session.create", { agent: "shell", cwd: repo, worktree: true, title: "refactor hello" })
const b = await c.request("session.create", { agent: "shell", cwd: repo, worktree: true, title: "bump answer" })
writeFileSync(path.join(a.worktreePath, "app.ts"), "export const answer = 1\nexport function hello(name: string) {\n  return `hi ${name}`\n}\n")
writeFileSync(path.join(b.worktreePath, "app.ts"), "export const answer = 42\nexport function hello() {\n  return 'hello'\n}\n")
await c.request("conflicts.scan", {})

const COLS = 150
const ROWS = 36
const screen = new Terminal({ cols: COLS, rows: ROWS, allowProposedApi: true })
const tui = Bun.spawn([process.execPath, MAIN], {
  cwd: repo,
  env,
  terminal: { cols: COLS, rows: ROWS, data: (_t, d) => screen.write(d) },
})
const show = async (label: string) => {
  await new Promise<void>((r) => screen.write("", r))
  const buf = screen.buffer.active
  const lines: string[] = []
  for (let y = 0; y < ROWS; y++) lines.push(buf.getLine(buf.viewportY + y)?.translateToString(true) ?? "")
  while (lines.length && !lines.at(-1)!.trim()) lines.pop()
  console.log(`\n──────── ${label} ────────\n` + lines.join("\n"))
}
const key = async (s: string, wait = 700) => {
  tui.terminal!.write(s)
  await Bun.sleep(wait)
}

const screenText = () => {
  const buf = screen.buffer.active
  let s = ""
  for (let y = 0; y < ROWS; y++) s += (buf.getLine(buf.viewportY + y)?.translateToString(true) ?? "") + "\n"
  return s
}

try {
  const started = Date.now()
  while (!screenText().includes("SESSIONS") && Date.now() - started < 20000) await Bun.sleep(200)
  console.log(`dashboard ready after ${Date.now() - started} ms`)
  await Bun.sleep(1500) // let the embedded terminal attach and draw
  await show("dashboard")
  await key("\r", 1200) // focus the embedded terminal of the selected session
  await key(process.platform === "win32" ? "Write-Output ('typed-from-' + 'dashboard')\r" : "echo typed-from-dashboard\r", 2000)
  await show("typing into the selected session")
  await key("\x1d") // Ctrl+] back to the dashboard
  await key("2", 2500)
  await show("diff view")
  await key("n", 900)
  await show("new session dialog")
  await key("\x1b")
  await key("q", 1500)
  const code = await Promise.race([tui.exited, Bun.sleep(4000).then(() => "still running")])
  console.log("\nTUI exit:", code)
  const sessions = await c.request("session.list")
  console.log("sessions still running after quitting the dashboard:", sessions.map((s: any) => `${s.id}:${s.status}`).join(" "))
} finally {
  tui.kill()
  await c.request("daemon.stop").catch(() => {})
  c.close()
  await Bun.sleep(700)
  rmSync(tmp, { recursive: true, force: true })
  process.exit(0)
}
