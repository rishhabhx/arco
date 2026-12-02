/**
 * Install arco for this user:  bun run install:local
 *
 * Builds dist/arco[.exe] and copies it to ~/.local/bin (set ARCO_INSTALL_DIR for another folder).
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

const build = Bun.spawnSync([process.execPath, path.join(root, "scripts", "build.ts")], { stdout: "inherit", stderr: "inherit" })
if (build.exitCode !== 0) process.exit(build.exitCode || 1)

mkdirSync(dir, { recursive: true })
for (const f of readdirSync(dir)) {
  if (!f.startsWith(`${exe}.old.`)) continue
  try {
    rmSync(path.join(dir, f))
  } catch {} // still running; a later install removes it
}
if (existsSync(target)) {
  try {
    rmSync(target)
  } catch {
    renameSync(target, `${target}.old.${Date.now()}`)
  }
}
copyFileSync(built, target)
if (!win) chmodSync(target, 0o755)
console.log(`installed ${target}`)

const norm = (p: string) => {
  const r = path.resolve(p).replace(/[\\/]+$/, "")
  return win ? r.toLowerCase() : r
}
const onPath = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean).some((p) => norm(p) === norm(dir))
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

// A daemon started from an older copy keeps running that copy until it restarts.
const { ArcoClient } = await import(path.join(root, "packages", "core", "src", "index.ts"))
const running = await ArcoClient.connect({ autostart: false, timeoutMs: 1500 }).catch(() => null)
if (running) {
  running.close()
  console.log("The arco daemon is running the previous version. To switch: arco daemon stop (agents it runs stop too), then any arco command.")
}
