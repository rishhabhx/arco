/**
 * Build a single arco executable:
 *   bun run build                        this machine        →  dist/arco[.exe]
 *   bun run build --target linux-arm64   one release target  →  dist/linux-arm64/arco
 *
 * Targets are the npm platform packages (packages/core/src/platform/release.ts). Each is built on its own
 * OS: another arch or libc of that OS is cross-compiled, which needs the dashboard renderer's
 * native package for it (`bun install --os=* --cpu=*` installs every one). macOS executables are
 * signed ad hoc there, which Apple Silicon requires.
 *
 * The executable runs the CLI, the dashboard, and the daemon (`arco daemon run`), so it needs
 * nothing else installed except git and the agents. On Windows it also carries Microsoft's ConPTY
 * (conpty.dll + OpenConsole.exe, fetched and checked by scripts/fetch-conpty.ts) for its arch,
 * which its sessions run on.
 */
import path from "node:path"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { CONPTY_VERSION } from "../packages/core/src/terminal/conpty.ts"
import { TARGETS, exeName, targetParts, type Target } from "../packages/core/src/platform/release.ts"
import { untarEntries } from "../packages/core/src/platform/update.ts"

const root = path.resolve(import.meta.dir, "..")
// Asset folders are given relative to the root; each is embedded under its own name (<arch>/...).
process.chdir(root)

const arg = process.argv.indexOf("--target")
const requested = arg > 0 ? process.argv[arg + 1] : undefined
if (requested !== undefined && !(TARGETS as readonly string[]).includes(requested)) {
  console.error(`unknown target ${requested}; one of: ${TARGETS.join(", ")}`)
  process.exit(2)
}

const core = path.dirname(Bun.resolveSync("@opentui/core/package.json", path.join(root, "packages/tui")))
const installed = (pkg: string) => {
  try {
    Bun.resolveSync(pkg, core)
    return true
  } catch {
    return false
  }
}

/** This machine's target. On Linux the libc is the one whose renderer package is installed here. */
function hostTarget(): Target {
  const base = `${process.platform}-${process.arch}`
  const musl =
    process.platform === "linux" &&
    (process.env.OPENTUI_LIBC === "musl" || (!process.env.OPENTUI_LIBC && !installed(`@opentui/core-${base}`)))
  return `${base}${musl ? "-musl" : ""}` as Target
}

const target = (requested as Target | undefined) ?? hostTarget()
const t = targetParts(target)
if (t.platform !== process.platform) {
  console.error(`${target} is built on ${t.platform} (this machine is ${process.platform})`)
  process.exit(2)
}
const renderer = `@opentui/core-${target}`
if (!installed(renderer)) await fetchRenderer(renderer)

/**
 * A target's renderer package that `bun install` didn't install (it skips another libc's), fetched
 * from the npm registry at the version the dashboard uses, checked against the registry's sha512,
 * and unpacked where the bundler finds it.
 */
async function fetchRenderer(pkg: string) {
  const { version } = JSON.parse(readFileSync(path.join(core, "package.json"), "utf8"))
  console.log(`${pkg} isn't installed; fetching ${version} from the npm registry`)
  const meta = await (await fetch(`https://registry.npmjs.org/${pkg}/${version}`)).json()
  const tgz = Buffer.from(await (await fetch(meta.dist.tarball)).arrayBuffer())
  if ("sha512-" + createHash("sha512").update(tgz).digest("base64") !== meta.dist.integrity) {
    console.error(`${pkg} ${version} doesn't match the registry's checksum`)
    process.exit(1)
  }
  const dest = path.join(root, "node_modules", ...pkg.split("/"))
  for (const [name, body] of untarEntries(Bun.gunzipSync(tgz), (n) => n.startsWith("package/"))) {
    const file = path.join(dest, name.slice("package/".length))
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, body)
  }
  // This process's resolver has already looked for it and remembers it missing: build in a fresh one.
  if (process.env.ARCO_RENDERER_FETCHED) {
    console.error(
      `${pkg} was unpacked in ${dest}, but the build still can't find it; to build other targets: bun install --os=* --cpu=*`,
    )
    process.exit(1)
  }
  const again = Bun.spawnSync([process.execPath, ...process.argv.slice(1)], {
    stdio: ["inherit", "inherit", "inherit"],
    env: { ...process.env, ARCO_RENDERER_FETCHED: "1" },
  })
  process.exit(again.exitCode ?? 1)
}

const assets: string[] = []
if (t.platform === "win32") {
  const fetched = Bun.spawnSync([process.execPath, path.join(import.meta.dir, "fetch-conpty.ts")], {
    stdio: ["ignore", "inherit", "inherit"],
    windowsHide: true,
  })
  if (fetched.exitCode !== 0) process.exit(1)
  const dir = path.join("vendor", "conpty", CONPTY_VERSION, t.arch)
  if (!existsSync(path.join(root, dir, "conpty.dll"))) {
    console.error(`no Microsoft ConPTY for ${t.arch} in ${dir}`)
    process.exit(1)
  }
  assets.push(dir)
}
// The JSX transform plugin belongs to the dashboard package; resolve it from there.
const solidPlugin = (await import(Bun.resolveSync("@opentui/solid/bun-plugin", path.join(root, "packages/tui"))))
  .default

// OpenTUI loads its native package by platform and, on Linux, by OPENTUI_LIBC at run time, and the
// bundler keeps every import it can't rule out, including the libc variant that isn't installed.
const define: Record<string, string> = { "process.env.ARCO_BUILD": JSON.stringify("compiled") }
if (t.platform === "linux") define["process.env.OPENTUI_LIBC"] = JSON.stringify(t.musl ? "musl" : "glibc")
const outDir = requested ? path.join(root, "dist", target) : path.join(root, "dist")
const outfile = path.join(outDir, exeName(target))
const bunTarget = `bun-${t.platform === "win32" ? "windows" : t.platform}-${t.arch}${t.musl ? "-musl" : ""}`

rmSync(outfile, { force: true })
mkdirSync(outDir, { recursive: true })
const t0 = Date.now()
const result = await Bun.build({
  entrypoints: [path.join(root, "packages/cli/src/main.ts")],
  // A .env or bunfig.toml in the folder arco runs in belongs to that project, not to arco: loaded,
  // its preload could stop arco from starting and its variables would reach the daemon and agents.
  compile: {
    outfile,
    target: bunTarget as any,
    autoloadDotenv: false,
    autoloadBunfig: false,
    ...(assets.length ? { assets } : {}),
  },
  plugins: [solidPlugin],
  minify: true,
  sourcemap: "linked",
  // Compiled ahead: every command and agent hook starts without parsing the whole bundle first.
  bytecode: true,
  format: "esm",
  define,
})
if (!result.success) {
  for (const log of result.logs) console.error(log)
  process.exit(1)
}
if (t.platform === "darwin") {
  const signed = Bun.spawnSync(["codesign", "--force", "--sign", "-", outfile], {
    stdio: ["ignore", "inherit", "inherit"],
  })
  if (signed.exitCode !== 0) {
    console.error(`codesign failed for ${outfile}`)
    process.exit(1)
  }
}
const mb = (statSync(outfile).size / 1024 / 1024).toFixed(1)
console.log(
  `built ${path.relative(root, outfile)} for ${target} (${mb} MB) in ${((Date.now() - t0) / 1000).toFixed(1)}s`,
)
