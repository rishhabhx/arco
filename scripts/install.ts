/**
 * install arco for this user:  bun run install:local
 *
 * builds dist/arco[.exe] (and arco-hook, with Rust) and copies them to ~/.local/bin (set ARCO_INSTALL_DIR for
 * another folder).
 * Windows can't overwrite an executable that is running (the daemon runs from it), so a running
 * copy is renamed aside first and removed by a later install once it has exited.
 * PATH is never changed here: if the folder isn't on it, the command to add it is printed.
 */
import path from "node:path"
import os from "node:os"
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs"

const root = path.resolve(import.meta.dir, "..")
const win = process.platform === "win32"
const exe = win ? "arco.exe" : "arco"
const built = path.join(root, "dist", exe)
const dir = path.resolve(process.env.ARCO_INSTALL_DIR ?? path.join(os.homedir(), ".local", "bin"))
const target = path.join(dir, exe)

const build = Bun.spawnSync([process.execPath, path.join(root, "scripts", "build.ts")], {
  stdout: "inherit",
  stderr: "inherit",
})
if (build.exitCode !== 0) process.exit(build.exitCode || 1)

mkdirSync(dir, { recursive: true })
/** a built file into the folder; a running copy (Windows can't overwrite one) is renamed aside first. */
function place(from: string, name: string) {
  const to = path.join(dir, name)
  for (const f of readdirSync(dir)) {
    if (!f.startsWith(`${name}.old.`)) continue
    try {
      rmSync(path.join(dir, f))
    } catch {} // still running; a later install removes it
  }
  if (existsSync(to)) {
    try {
      rmSync(to)
    } catch {
      renameSync(to, `${to}.old.${Date.now()}`)
    }
  }
  copyFileSync(from, to)
  if (!win) chmodSync(to, 0o755)
}
place(built, exe)
// arco-hook, when it was built (it needs Rust): agents' hooks run it beside arco.
const hookExe = win ? "arco-hook.exe" : "arco-hook"
if (existsSync(path.join(root, "dist", hookExe))) {
  place(path.join(root, "dist", hookExe), hookExe)
  console.log(`installed ${path.join(dir, hookExe)}`)
}
console.log(`installed ${target}`)

const norm = (p: string) => {
  const r = path.resolve(p).replace(/[\\/]+$/, "")
  return win ? r.toLowerCase() : r
}
const onPath = (process.env.PATH ?? "")
  .split(path.delimiter)
  .filter(Boolean)
  .some((p) => norm(p) === norm(dir))
if (!onPath) {
  console.log(`\n${dir} is not on your PATH. To add it:`)
  console.log(
    win
      ? `  [Environment]::SetEnvironmentVariable("Path", [Environment]::GetEnvironmentVariable("Path", "User") + ";${dir}", "User")\n  then open a new terminal.`
      : `  echo 'export PATH="${dir}:$PATH"' >> ~/.profile   (or your shell's rc file), then open a new terminal.`,
  )
} else {
  const found = Bun.which("arco")
  if (found && norm(path.dirname(found)) !== norm(dir)) console.log(`note: ${found} comes before it on PATH`)
}

// a daemon started from an older copy keeps running that copy until it restarts. with no agent
// mid-turn it restarts now, from the new copy, and the agents it ran continue in the new daemon.
const { ArcoClient, atWork } = await import(path.join(root, "packages", "core", "src", "index.ts"))
const running = await ArcoClient.connect({ autostart: false, timeoutMs: 1500 }).catch(() => null)
if (running) {
  const sessions = await running.request("session.list", { external: false }).catch(() => null)
  running.close()
  const busy: unknown[] | null = sessions ? atWork(sessions) : null
  if (busy && busy.length === 0) {
    console.log("")
    const r = Bun.spawnSync([target, "daemon", "restart"], { stdout: "inherit", stderr: "inherit", windowsHide: true })
    if (r.exitCode !== 0) console.log("The arco daemon still runs the previous version. To switch: arco daemon restart")
  } else {
    const n = busy?.length ?? 0
    const why = n ? `, and ${n === 1 ? "an agent is" : `${n} agents are`} mid-turn there` : ""
    console.log(
      `\nThe arco daemon still runs the previous version${why}. Restart it when ${n ? (n === 1 ? "it finishes" : "they finish") : "you're ready"}, or now (agents continue where they were): arco daemon restart`,
    )
  }
}
