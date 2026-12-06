/**
 * Manual check of `arco open` with the platform's real terminal (Windows Terminal on Windows). It
 * opens visible windows, so it isn't part of `bun run test`:
 *   bun packages/cli/test/open-terminal.ts
 *
 * Under an isolated daemon it starts a shell session at an odd size (77x19) and checks:
 *   - `arco open` in a new window attaches (the session takes the window's size)
 *   - typed input reaches the session while the window is attached
 *   - a second `arco open` (a tab in the open window) is another live view of the same process
 *   - closing one terminal leaves the session running
 *   - stopping the session closes the remaining terminal, and no attach process is left behind
 */
import path from "node:path"
import os from "node:os"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"

const MAIN = path.resolve(import.meta.dir, "../src/main.ts")
const win = process.platform === "win32"
const tmp = mkdtempSync(path.join(os.tmpdir(), "arco-open-"))
const repo = path.join(tmp, "open check")
const home = path.join(tmp, "home")
Object.assign(process.env, {
  ARCO_HOME: home,
  ARCO_SOCKET: win ? `\\\\.\\pipe\\arco-open-${process.pid}` : path.join(tmp, "s.sock"),
  ARCO_SELF: JSON.stringify([process.execPath, MAIN]),
  ARCO_WATCH: "0",
})
delete process.env.ARCO_SESSION_ID
mkdirSync(repo, { recursive: true })
mkdirSync(home, { recursive: true })
const setTarget = (target: "window" | "tab") =>
  writeFileSync(path.join(home, "config.toml"), `[terminal]\nwindowsTarget = "${target}"\n`)

async function arco(...args: string[]) {
  const p = Bun.spawn([process.execPath, MAIN, ...args, "--json"], {
    env: process.env,
    cwd: repo,
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  })
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  if (code !== 0) throw new Error(`arco ${args.join(" ")} exited ${code}: ${err}`)
  return out.trim() ? JSON.parse(out) : null
}

/** Processes running `arco attach <id>`, oldest first (the attach itself, not a launcher whose arguments mention it). */
async function attachProcesses(id: string, all = false): Promise<{ pid: number; name: string; parent: string }[]> {
  if (win) {
    const script = `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'main\\.ts.{0,2}attach ${id}' } | Sort-Object CreationDate | ForEach-Object { "$($_.ProcessId) $($_.Name) $((Get-Process -Id $_.ParentProcessId -ErrorAction SilentlyContinue).ProcessName)" }`
    const p = Bun.spawnSync(["powershell.exe", "-NoProfile", "-Command", script], { windowsHide: true })
    const self = path.basename(process.execPath).toLowerCase()
    return p.stdout
      .toString()
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map((l) => ({ pid: Number(l.split(" ")[0]), name: l.split(" ")[1] ?? "?", parent: l.split(" ")[2] || "(gone)" }))
      .filter((x) => all || x.name.toLowerCase() === self)
  }
  const p = Bun.spawnSync(["ps", "-eo", "pid=,ppid=,args="])
  return p.stdout
    .toString()
    .split("\n")
    .filter((l) => l.includes(`attach ${id}`) && l.includes("main.ts") && (all || l.includes(process.execPath)))
    .map((l) => ({
      pid: Number(l.trim().split(/\s+/)[0]),
      name: l.trim().split(/\s+/)[2] ?? "?",
      parent: l.trim().split(/\s+/)[1]!,
    }))
}

/** Windows Terminal processes, to close only the windows this check opened. */
function terminalPids(): number[] {
  if (!win) return []
  const p = Bun.spawnSync(
    [
      "powershell.exe",
      "-NoProfile",
      "-Command",
      "Get-Process WindowsTerminal -ErrorAction SilentlyContinue | ForEach-Object { $_.Id }",
    ],
    { windowsHide: true },
  )
  return p.stdout.toString().trim().split(/\r?\n/).filter(Boolean).map(Number)
}
const terminalsBefore = new Set(terminalPids())

/**
 * The tab whose attach this check kills stays open (Windows Terminal keeps a tab whose process
 * failed, to show the message). Close windows opened by this check: started during it and titled
 * "arco · …", so a terminal the user already had open is never touched.
 */
function closeOwnWindows() {
  const ours = terminalPids().filter((pid) => !terminalsBefore.has(pid))
  for (const pid of ours) {
    const script = `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($p -and $p.MainWindowTitle -like 'arco *') { [void]$p.CloseMainWindow() }`
    Bun.spawnSync(["powershell.exe", "-NoProfile", "-Command", script], { windowsHide: true })
  }
}

const results: [string, boolean, string][] = []
const check = (name: string, ok: boolean, detail = "") => {
  results.push([name, ok, detail])
  console.log(`${ok ? "ok  " : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`)
}
async function until<T>(fn: () => Promise<T | false | null | undefined>, ms = 20000): Promise<T | null> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const v = await fn()
    if (v) return v
    await Bun.sleep(250)
  }
  return null
}

const { ArcoClient } = await import("@arco/core")
await arco("daemon", "start")
const c = await ArcoClient.connect({ autostart: false })
let id = ""
try {
  const s: any = await c.request("session.create", {
    agent: "shell",
    cwd: repo,
    worktree: false,
    title: "terminal check",
    cols: 77,
    rows: 19,
  })
  id = s.id
  const get = async () => (await c.request("session.get", { id })) as any
  await until(async () => (await get()).status === "waiting")

  // 1. A new window attaches and takes over the size.
  setTarget("window")
  const opened = await arco("open", id)
  const first = await until(async () => {
    const x = await get()
    return x.attached === 1 && x.cols !== 77 && x
  })
  check(
    "opens in a new window and attaches",
    Boolean(first),
    first ? `${opened.terminal}, session resized to ${first.cols}x${first.rows}` : "never attached",
  )
  const procs1 = await attachProcesses(id)
  const everything = await attachProcesses(id, true)
  check(
    "the attach runs inside the terminal",
    procs1.length === 1,
    everything.map((p) => `${p.name} ${p.pid} under ${p.parent}`).join(", "),
  )

  // 2. Input reaches the session while the window is attached.
  await arco("send", id, "echo arco-open-check")
  const echoed = await until(async () =>
    ((await c.request("session.screen", { id })) as any).text.includes("arco-open-check"),
  )
  check("input reaches the attached session", Boolean(echoed))

  // 3. A second open: a tab in the open window, another view of the same process.
  setTarget("tab")
  const pidBefore = (await get()).pid
  await arco("open", id)
  const second = await until(async () => (await get()).attached === 2)
  const procs2 = await attachProcesses(id)
  check(
    "a second open adds a tab with another live view",
    Boolean(second) && procs2.length === 2 && (await get()).pid === pidBefore,
    `${procs2.length} attach processes, same shell pid ${pidBefore}`,
  )

  // 4. Closing one terminal leaves the session running.
  const newest = procs2.at(-1)
  if (newest) process.kill(newest.pid)
  const one = await until(async () => (await get()).attached === 1)
  const still = await get()
  check(
    "closing a terminal leaves the session running",
    Boolean(one) && still.status === "waiting",
    `status ${still.status}, ${still.attached} view left`,
  )

  // 5. Stopping the session closes the last terminal; nothing is left behind.
  await c.request("session.stop", { id })
  const zero = await until(async () => (await get()).attached === 0 && (await attachProcesses(id)).length === 0)
  check(
    "stopping the session closes the remaining terminal",
    Boolean(zero),
    `${(await attachProcesses(id)).length} attach processes left`,
  )
} catch (e) {
  check("no unexpected error", false, String(e))
} finally {
  if (id)
    for (const p of await attachProcesses(id))
      try {
        process.kill(p.pid)
      } catch {}
  await Bun.sleep(500)
  closeOwnWindows()
  c.close()
  await arco("daemon", "stop").catch(() => {})
  await Bun.sleep(500)
  try {
    rmSync(tmp, { recursive: true, force: true })
  } catch {}
  const failed = results.filter(([, ok]) => !ok).length
  console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed")
  process.exit(failed ? 1 : 0)
}
