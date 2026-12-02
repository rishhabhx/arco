/**
 * Build a single arco executable for this machine:  bun run build   →  dist/arco[.exe]
 *
 * The dashboard's native renderer is a per-platform package, so each platform is built on that
 * platform (CI builds all three). The executable runs the CLI, the dashboard, and the daemon
 * (`arco daemon run`), so it needs nothing else installed except git and the agents.
 */
import path from "node:path"
import { mkdirSync, rmSync, statSync } from "node:fs"

const root = path.resolve(import.meta.dir, "..")
// The JSX transform plugin belongs to the dashboard package; resolve it from there.
const solidPlugin = (await import(Bun.resolveSync("@opentui/solid/bun-plugin", path.join(root, "packages/tui")))).default
const outDir = path.join(root, "dist")
const exe = process.platform === "win32" ? "arco.exe" : "arco"
const outfile = path.join(outDir, exe)

rmSync(outfile, { force: true })
mkdirSync(outDir, { recursive: true })
const t0 = Date.now()
const result = await Bun.build({
  entrypoints: [path.join(root, "packages/cli/src/main.ts")],
  compile: { outfile },
  plugins: [solidPlugin],
  minify: true,
  sourcemap: "linked",
  define: { "process.env.ARCO_BUILD": JSON.stringify("compiled") },
})
if (!result.success) {
  for (const log of result.logs) console.error(log)
  process.exit(1)
}
const mb = (statSync(outfile).size / 1024 / 1024).toFixed(1)
console.log(`built ${path.relative(root, outfile)} (${mb} MB) in ${((Date.now() - t0) / 1000).toFixed(1)}s`)
