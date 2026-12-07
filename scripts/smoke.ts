/**
 * smoke-test the built executable on its own (no source tree, no ARCO_SELF): version, doctor,
 * a session in a throwaway repo, and the dashboard drawn in a hidden PTY.
 *   bun run build && bun scripts/smoke.ts
 */
import path from "node:path"
import os from "node:os"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"

const root = path.resolve(import.meta.dir, "..")
const { Terminal } = await import(Bun.resolveSync("@xterm/headless", path.join(root, "packages/core")))
const exe = path.join(root, "dist", process.platform === "win32" ? "arco.exe" : "arco")
if (!existsSync(exe)) {
  console.error(`${exe} not found; run: bun run build`)
  process.exit(2)
}
const tmp = mkdtempSync(path.join(os.tmpdir(), "arco-smoke-"))
const repo = path.join(tmp, "repo")
const env: Record<string, string> = {
  ...(process.env as Record<string, string>),
  ARCO_HOME: path.join(tmp, "home"),
  ARCO_GEMINI_HOME: path.join(tmp, "gemini"),
  ARCO_SOCKET: process.platform === "win32" ? `\\\\.\\pipe\\arco-smoke-${process.pid}` : path.join(tmp, "s.sock"),
  ARCO_WATCH: "0",
  // as on a first start: arco's font isn't installed (so the dashboard offers it), and no terminal settings are
  // touched. the npm registry isn't asked for a newer arco.
  ARCO_FONT_DIR: path.join(tmp, "fonts"),
  ARCO_TERMINAL_SETTINGS: "",
  ARCO_NO_UPDATE_CHECK: "1",
  ARCO_PROBE: "0",
}
delete env.ARCO_SELF
delete env.ARCO_SESSION_ID

let failures = 0
const check = (label: string, ok: boolean, detail = "") => {
  if (!ok) failures++
  console.log(`${ok ? "✓" : "✗"} ${label}${detail ? `  ${detail}` : ""}`)
}
async function arco(...args: string[]) {
  const p = Bun.spawn([exe, ...args], { env, cwd: repo, stdout: "pipe", stderr: "pipe", windowsHide: true })
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  return { out: out.trim(), err: err.trim(), code }
}

mkdirSync(repo, { recursive: true })
const git = (...a: string[]) => Bun.spawnSync(["git", ...a], { cwd: repo, windowsHide: true })
git("init", "-q", "-b", "main")
writeFileSync(path.join(repo, "a.txt"), "a\n")
git("add", "-A")
git("-c", "user.email=t@e", "-c", "user.name=t", "commit", "-qm", "init")
// the project's own Bun config is not arco's: a preload that isn't there must not stop arco.
writeFileSync(path.join(repo, "bunfig.toml"), 'preload = ["./not-here.ts"]\n')

try {
  const v = await arco("--version")
  check(
    "version (in a folder whose bunfig.toml has a preload)",
    v.code === 0 && /\d+\.\d+\.\d+/.test(v.out),
    v.out || v.err,
  )

  const d = await arco("doctor", "--json")
  const report = d.out ? JSON.parse(d.out) : null
  const byId = Object.fromEntries((report?.checks ?? []).map((c: any) => [c.id, c.status]))
  // a machine with no coding agent installed (CI) fails the agents check; nothing else may fail.
  const failed = (report?.checks ?? []).filter((c: any) => c.status === "fail").map((c: any) => c.id)
  const doctorOk =
    report !== null && byId.git === "ok" && byId.pty === "ok" && failed.every((id: string) => id === "agents")
  check(
    "doctor (daemon autostarted from the executable)",
    doctorOk && d.code === (failed.length ? 1 : 0),
    JSON.stringify(byId),
  )

  const n = await arco("new", "--agent", "shell", "--worktree", "--title", "smoke", "--json")
  const s = n.out ? JSON.parse(n.out).session : null
  check(
    "new session in a worktree",
    n.code === 0 && Boolean(s?.worktreePath && existsSync(s.worktreePath)),
    s?.worktreePath ?? n.err,
  )
  if (s) {
    writeFileSync(path.join(s.worktreePath, "b.txt"), "b\n")
    const diff = await arco("diff", s.id, "--stat")
    check("diff", diff.out.includes("b.txt"), diff.out)
    const settings = path.join(env.ARCO_HOME!, "sessions", s.id)
    check("session folder", existsSync(settings))
  }

  // the dashboard, drawn in a hidden PTY.
  const screen = new Terminal({ cols: 140, rows: 36, allowProposedApi: true })
  const tui = Bun.spawn([exe], {
    env,
    cwd: repo,
    terminal: { cols: 140, rows: 36, data: (_t, data) => screen.write(data) },
  })
  const text = () => {
    const b = screen.buffer.active
    let t = ""
    for (let y = 0; y < 36; y++) t += (b.getLine(b.viewportY + y)?.translateToString(true) ?? "") + "\n"
    return t
  }
  const end = Date.now() + 20000
  while (!text().includes("enter to start") && Date.now() < end) await Bun.sleep(200)
  check(
    "start screen",
    text().includes("parallel coding agents") && /✓ \d+ sessions?/.test(text()),
    text()
      .match(/✓ .*/g)
      ?.map((l) => l.trim())
      .join(" | "),
  )
  tui.terminal!.write("\r")
  let loader = false
  // a first start offers arco's font over the tabs, once; n puts it away, nothing downloaded.
  while (!text().includes("x don't ask again") && Date.now() < end) {
    loader ||= text().includes("starting arco")
    await Bun.sleep(50)
  }
  check("enter shows the loader, then arco's font is offered", loader && text().includes("WITH OPENMONO NERD"))
  tui.terminal!.write("n")
  while (!text().includes("─ Projects ─") && Date.now() < end) await Bun.sleep(50)
  check("not now: the projects", text().includes("this folder · not saved yet") && !existsSync(path.join(tmp, "fonts")))
  // the repo it was started in is offered: Enter names it (its folder's name), Enter saves and opens it.
  tui.terminal!.write("\r")
  while (!text().includes("─ New project ─") && Date.now() < end) await Bun.sleep(100)
  tui.terminal!.write("\r")
  while (!text().includes("─ Sessions · ") && Date.now() < end) await Bun.sleep(100)
  check("a project opens its dashboard", text().includes("arco code  repo"))
  await Bun.sleep(800)
  const drawn = text()
  check("dashboard draws", drawn.includes("─ Sessions · ") && drawn.includes("smoke"))
  tui.terminal!.write("q")
  const exited = await Promise.race([tui.exited.then(() => true), Bun.sleep(4000).then(() => false)])
  check("dashboard quits on q", exited)
  if (!exited) tui.kill()
  await Bun.sleep(300)
  // written after the terminal is restored, so it stays on the main screen.
  check("exit note stays on screen", text().includes("agents keep running"))
} finally {
  await arco("daemon", "stop")
  await Bun.sleep(600)
  rmSync(tmp, { recursive: true, force: true })
}
console.log(failures ? `\n${failures} check(s) failed` : "\nall checks passed")
process.exit(failures ? 1 : 0)
