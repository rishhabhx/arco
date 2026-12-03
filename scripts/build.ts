/**
 * Build a single arco executable for this machine:  bun run build   →  dist/arco[.exe]
 *
 * The dashboard's native renderer is a per-platform package, so each platform is built on that
 * platform (CI builds all three). The executable runs the CLI, the dashboard, and the daemon
 * (`arco daemon run`), so it needs nothing else installed except git and the agents.
 *
 * On Windows it also carries Microsoft's ConPTY (conpty.dll + OpenConsole.exe, fetched and checked
 * by scripts/fetch-conpty.ts), which its sessions run on.
 */
import path from "node:path"
import { existsSync, mkdirSync, rmSync, statSync } from "node:fs"
import { CONPTY_VERSION } from "../packages/core/src/conpty.ts"

const root = path.resolve(import.meta.dir, "..")
// Asset folders are given relative to the root; each is embedded under its own name (<arch>/...).
process.chdir(root)
const assets: string[] = []
if (process.platform === "win32") {
  const fetched = Bun.spawnSync([process.execPath, path.join(import.meta.dir, "fetch-conpty.ts")], { stdio: ["ignore", "inherit", "inherit"], windowsHide: true })
  if (fetched.exitCode !== 0) process.exit(1)
  const dir = path.join("vendor", "conpty", CONPTY_VERSION, process.arch)
  if (!existsSync(path.join(root, dir, "conpty.dll"))) {
    console.error(`no Microsoft ConPTY for ${process.arch} in ${dir}`)
    process.exit(1)
  }
  assets.push(dir)
}
// The JSX transform plugin belongs to the dashboard package; resolve it from there.
const solidPlugin = (await import(Bun.resolveSync("@opentui/solid/bun-plugin", path.join(root, "packages/tui")))).default

// OpenTUI loads its native package by platform and, on Linux, by OPENTUI_LIBC at run time, and the
// bundler keeps every import it can't rule out, including the libc variant that isn't installed.
// The executable is built for this machine, so the libc is the one whose package is installed here.
function linuxLibc(): string {
  if (process.env.OPENTUI_LIBC) return process.env.OPENTUI_LIBC
  const core = path.dirname(Bun.resolveSync("@opentui/core/package.json", path.join(root, "packages/tui")))
  try {
    Bun.resolveSync(`@opentui/core-linux-${process.arch}`, core)
    return "glibc"
  } catch {
    return "musl"
  }
}
const define: Record<string, string> = { "process.env.ARCO_BUILD": JSON.stringify("compiled") }
if (process.platform === "linux") define["process.env.OPENTUI_LIBC"] = JSON.stringify(linuxLibc())
const outDir = path.join(root, "dist")
const exe = process.platform === "win32" ? "arco.exe" : "arco"
const outfile = path.join(outDir, exe)

rmSync(outfile, { force: true })
mkdirSync(outDir, { recursive: true })
const t0 = Date.now()
const result = await Bun.build({
  entrypoints: [path.join(root, "packages/cli/src/main.ts")],
  compile: { outfile, ...(assets.length ? { assets } : {}) },
  plugins: [solidPlugin],
  minify: true,
  sourcemap: "linked",
  define,
})
if (!result.success) {
  for (const log of result.logs) console.error(log)
  process.exit(1)
}
const mb = (statSync(outfile).size / 1024 / 1024).toFixed(1)
console.log(`built ${path.relative(root, outfile)} (${mb} MB) in ${((Date.now() - t0) / 1000).toFixed(1)}s`)
