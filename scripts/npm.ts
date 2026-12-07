/**
 * the npm packages: `arcocode`, whose `arco` command (scripts/npm/arco.js) runs the executable from
 * `@arcocode/<target>`, one package per platform, each an optional dependency npm installs only on
 * its platform.
 *
 *   bun scripts/npm.ts version <v>          set arco's version (the build reports it) everywhere
 *   bun scripts/npm.ts pack [--allow-missing]
 *        dist/<target>/arco[.exe] (dist/arco[.exe] for this machine), and arco-hook beside it when it was
 *        built, → dist/npm/<package>/bin/
 *   bun scripts/npm.ts check                npm accepts the packed packages; `arco --version` works through them
 *   bun scripts/npm.ts publish [--tag latest|next] [--direct] [--dry-run]
 *        stage each platform package, then arcocode (whose optional dependencies they are), for a
 *        maintainer to approve with 2FA; --direct publishes them at once instead
 *
 * the release workflow builds every target on its OS and runs pack and publish; publishing needs an
 * npm token (NODE_AUTH_TOKEN) and npm 11.15 or later. the README and LICENSE ship in the packages;
 * so do the install scripts, so a CDN that serves npm files can serve them.
 */
import path from "node:path"
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import {
  NPM_PACKAGE,
  TARGETS,
  exeName,
  isVersion,
  platformPackage,
  targetParts,
  type Target,
} from "../packages/core/src/platform/release.ts"

const root = path.resolve(import.meta.dir, "..")
const out = path.join(root, "dist", "npm")
const versionFile = path.join(root, "packages", "core", "src", "version.ts")
const readVersion = () => /VERSION = "([^"]+)"/.exec(readFileSync(versionFile, "utf8"))![1]!

const DESCRIPTION =
  "Parallel coding agents, orchestrated: Claude Code, Codex, OpenCode and others side by side, one git worktree each, from your terminal."
const KEYWORDS = ["coding-agents", "claude-code", "codex", "opencode", "git-worktree", "terminal", "tui", "cli"]
const OS_NAME = { win32: "Windows", darwin: "macOS", linux: "Linux" } as const

/** the license of the root package.json, when it names one; the packages carry the same. */
function license(): Record<string, string> {
  const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"))
  return typeof pkg.license === "string" ? { license: pkg.license } : {}
}

function setVersion(v: string) {
  if (!isVersion(v)) throw new Error(`not a version: ${v}`)
  writeFileSync(versionFile, readFileSync(versionFile, "utf8").replace(/VERSION = "[^"]+"/, `VERSION = "${v}"`))
  for (const dir of readdirSync(path.join(root, "packages"))) {
    const file = path.join(root, "packages", dir, "package.json")
    if (!existsSync(file)) continue
    writeFileSync(file, readFileSync(file, "utf8").replace(/"version": "[^"]+"/, `"version": "${v}"`))
  }
  // the lockfile records the workspace packages' versions; `bun install --frozen-lockfile` checks them.
  const lock = path.join(root, "bun.lock")
  writeFileSync(lock, readFileSync(lock, "utf8").replace(/("name": "@arco\/[a-z]+",\s*"version": ")[^"]+"/g, `$1${v}"`))
  // the Rust crates share the workspace's version; Cargo.lock records it too (`cargo build --locked` checks it).
  const cargo = path.join(root, "Cargo.toml")
  const workspace = readFileSync(cargo, "utf8").replace(/(\[workspace\.package\][^[]*?\nversion = ")[^"]+"/, `$1${v}"`)
  writeFileSync(cargo, workspace)
  // the workspace's own crates are the lockfile's packages that come from no source (arcod's name included).
  const cargoLock = path.join(root, "Cargo.lock")
  if (existsSync(cargoLock)) {
    const blocks = readFileSync(cargoLock, "utf8").split(/(?=^\[\[package\]\]$)/m)
    const own = (b: string) => b.startsWith("[[package]]") && !/^source = /m.test(b)
    const set = (b: string) => (own(b) ? b.replace(/^version = "[^"]+"/m, `version = "${v}"`) : b)
    writeFileSync(cargoLock, blocks.map(set).join(""))
  }
  console.log(`arco ${v}`)
}

/** arco-hook's file name on a target. */
const hookName = (t: Target) => (targetParts(t).platform === "win32" ? "arco-hook.exe" : "arco-hook")

function builtExecutable(t: Target): string | null {
  const own = path.join(root, "dist", t, exeName(t))
  if (existsSync(own)) return own
  // `bun run build` without a target builds this machine's into dist/.
  const host = `${process.platform}-${process.arch}`
  const plain = path.join(root, "dist", exeName(t))
  return existsSync(plain) &&
    (t === host || t === `${host}-musl`) &&
    Bun.spawnSync([plain, "--version"]).stdout.toString().trim().endsWith(readVersion())
    ? plain
    : null
}

function pack(allowMissing: boolean) {
  const version = readVersion()
  rmSync(out, { recursive: true, force: true })
  const packed: Target[] = []
  for (const t of TARGETS) {
    const exe = builtExecutable(t)
    if (!exe) {
      if (allowMissing) continue
      throw new Error(`no executable for ${t}: bun run build --target ${t} (on ${targetParts(t).platform})`)
    }
    const p = targetParts(t)
    const dir = path.join(out, platformPackage(t))
    mkdirSync(path.join(dir, "bin"), { recursive: true })
    copyFileSync(exe, path.join(dir, "bin", exeName(t)))
    if (p.platform !== "win32") chmodSync(path.join(dir, "bin", exeName(t)), 0o755)
    // arco-hook, built beside the executable: what agents' hooks run when it's there.
    const hook = path.join(path.dirname(exe), hookName(t))
    if (existsSync(hook)) {
      copyFileSync(hook, path.join(dir, "bin", hookName(t)))
      if (p.platform !== "win32") chmodSync(path.join(dir, "bin", hookName(t)), 0o755)
    }
    const label = `${OS_NAME[p.platform]} ${p.arch}${p.platform === "linux" ? (p.musl ? " (musl)" : " (glibc)") : ""}`
    writeJson(path.join(dir, "package.json"), {
      name: platformPackage(t),
      version,
      description: `The arco executable for ${label}. Install ${NPM_PACKAGE}, which uses it.`,
      ...license(),
      os: [p.platform],
      cpu: [p.arch],
      ...(p.platform === "linux" ? { libc: [p.musl ? "musl" : "glibc"] } : {}),
      files: ["bin/"],
      preferUnplugged: true,
    })
    copyLicense(dir)
    writeFileSync(
      path.join(dir, "README.md"),
      `# ${platformPackage(t)}\n\nThe arco executable for ${label}. Install [${NPM_PACKAGE}](https://www.npmjs.com/package/${NPM_PACKAGE}) instead.\n`,
    )
    packed.push(t)
  }

  const main = path.join(out, NPM_PACKAGE)
  mkdirSync(path.join(main, "bin"), { recursive: true })
  copyFileSync(path.join(import.meta.dir, "npm", "arco.js"), path.join(main, "bin", "arco.js"))
  chmodSync(path.join(main, "bin", "arco.js"), 0o755)
  for (const f of ["install.sh", "install.ps1"]) copyFileSync(path.join(import.meta.dir, "npm", f), path.join(main, f))
  writeJson(path.join(main, "package.json"), {
    name: NPM_PACKAGE,
    version,
    description: DESCRIPTION,
    keywords: KEYWORDS,
    ...license(),
    bin: { arco: "bin/arco.js" },
    files: ["bin/", "assets/", "install.sh", "install.ps1"],
    engines: { node: ">=18" },
    // every platform, even one this pack lacks: npm skips the ones it can't install.
    optionalDependencies: Object.fromEntries(TARGETS.map((t) => [platformPackage(t), version])),
  })
  mkdirSync(path.join(main, "assets"), { recursive: true })
  copyFileSync(path.join(root, "assets", "arco.svg"), path.join(main, "assets", "arco.svg"))
  // the model list arco refreshes from (jsDelivr serves it from the published package).
  copyFileSync(path.join(root, "assets", "models.json"), path.join(main, "assets", "models.json"))
  writeFileSync(path.join(main, "README.md"), readme(version))
  copyLicense(main)
  console.log(
    `packed ${NPM_PACKAGE} ${version} with ${packed.length} of ${TARGETS.length} platforms in ${path.relative(root, out)}`,
  )
  if (packed.length < TARGETS.length) console.log(`missing: ${TARGETS.filter((t) => !packed.includes(t)).join(", ")}`)
}

/**
 * the repository's README, as arcocode's page on npm. the packages have no repository to resolve
 * relative links against: the picture comes from this version's package through jsDelivr, and the
 * link to the license points at its text.
 */
function readme(version: string): string {
  return (
    readFileSync(path.join(root, "README.md"), "utf8")
      .replaceAll('src="assets/', `src="https://cdn.jsdelivr.net/npm/${NPM_PACKAGE}@${version}/assets/`)
      .replaceAll("](LICENSE)", "](https://opensource.org/license/mit)")
      // the contributor docs are in the repository, not the package.
      .replace(/^.*\]\(CONTRIBUTING\.md\).*\n\n?/m, "")
  )
}

/** the repository's LICENSE, in a package (npm always ships it). */
function copyLicense(dir: string) {
  const file = path.join(root, "LICENSE")
  if (existsSync(file)) copyFileSync(file, path.join(dir, "LICENSE"))
}

function writeJson(file: string, value: unknown) {
  writeFileSync(file, JSON.stringify(value, null, 2) + "\n")
}

/**
 * the packed packages work: npm accepts each one, and arcocode's `arco` command, run by node as npm
 * would, finds this machine's executable among them and reports this version.
 */
function check() {
  const version = readVersion()
  // packages by name: arcocode, and the platform packages in their scope's folder.
  const dirs = readdirSync(out)
    .flatMap((d) => (d.startsWith("@") ? readdirSync(path.join(out, d)).map((p) => `${d}/${p}`) : [d]))
    .filter((d) => existsSync(path.join(out, d, "package.json")))
  if (!dirs.includes(NPM_PACKAGE)) throw new Error("nothing packed: bun scripts/npm.ts pack")
  for (const dir of dirs) {
    const r = Bun.spawnSync(["npm", "pack", "--dry-run", "--json"], {
      cwd: path.join(out, dir),
      stdout: "pipe",
      stderr: "pipe",
    })
    if (r.exitCode !== 0)
      throw new Error(`npm rejects ${dir}: ${r.stderr.toString().trim().split("\n").slice(-3).join(" ")}`)
    const [info] = JSON.parse(r.stdout.toString())
    console.log(
      `✓ ${info.name}@${info.version}: ${info.entryCount} files, ${(info.size / 1024 / 1024).toFixed(1)} MB packed`,
    )
  }
  // NODE_PATH stands in for node_modules: the packages sit side by side in dist/npm.
  const run = Bun.spawnSync(["node", path.join(out, NPM_PACKAGE, "bin", "arco.js"), "--version"], {
    env: { ...process.env, NODE_PATH: out },
    stdout: "pipe",
    stderr: "pipe",
  })
  const reported = run.stdout.toString().trim()
  if (run.exitCode !== 0 || reported !== version)
    throw new Error(
      `arco through the npm launcher: exit ${run.exitCode}, "${reported || run.stderr.toString().trim()}" (expected ${version})`,
    )
  console.log(`✓ arco --version through the npm launcher: ${reported}`)
  // this machine's arco-hook, when it was built: it runs, quietly, with no daemon to report to.
  const host = TARGETS.find((t) => t === `${process.platform}-${process.arch}`)
  const hook = host && path.join(out, platformPackage(host), "bin", hookName(host))
  if (hook && existsSync(hook)) {
    const r = Bun.spawnSync([hook, "hook", "claude", "Stop"], {
      env: {
        ...process.env,
        ARCO_SOCKET: process.platform === "win32" ? "\\\\.\\pipe\\arco-check-none" : "/nonexistent/arco.sock",
      },
      stdin: new Blob(["{}"]),
      stdout: "pipe",
      stderr: "pipe",
    })
    if (r.exitCode !== 0 || r.stdout.length) throw new Error(`arco-hook: exit ${r.exitCode}, "${r.stdout.toString()}"`)
    console.log(`✓ arco-hook runs and stays quiet`)
  }
}

/**
 * staged (the default): each package waits on npm until a maintainer approves it with 2FA, on
 * npmjs.com (Staged Packages) or with `npm stage approve <id>`; tokens that publish directly lose
 * that right in January 2027. --direct publishes at once, while the token still may.
 */
function publish(tag: string, dryRun: boolean, direct: boolean) {
  if (!existsSync(path.join(out, NPM_PACKAGE, "package.json")))
    throw new Error("nothing packed: bun scripts/npm.ts pack")
  const missing = TARGETS.filter((t) => !existsSync(path.join(out, platformPackage(t), "package.json")))
  if (missing.length && !dryRun)
    throw new Error(`refusing to publish without every platform (missing ${missing.join(", ")})`)
  // published directly, platforms go first: arcocode names them, and an install between the two would
  // miss them. staged, nothing is public until it's approved, so arcocode goes first: a name the
  // registry refuses shows before eight platform packages are staged.
  const version = readVersion()
  const platforms = TARGETS.filter((t) => !missing.includes(t)).map(platformPackage)
  const held: string[] = []
  for (const dir of direct ? [...platforms, NPM_PACKAGE] : [NPM_PACKAGE, ...platforms]) {
    // a run that stopped part way is run again: what it published stays (npm never takes a version twice).
    const published = Bun.spawnSync(["npm", "view", `${dir}@${version}`, "version"], {
      stdout: "pipe",
      stderr: "ignore",
    })
    if (published.exitCode === 0 && published.stdout.toString().trim() === version) {
      console.log(`${dir}@${version} is already published`)
      continue
    }
    const args = [
      "npm",
      ...(direct ? ["publish"] : ["stage", "publish"]),
      "--access",
      "public",
      "--tag",
      tag,
      ...(dryRun ? ["--dry-run"] : []),
    ]
    console.log(`$ ${args.join(" ")}   (${dir})`)
    const r = Bun.spawnSync(args, { cwd: path.join(out, dir), stdout: "inherit", stderr: "pipe" })
    const err = r.stderr.toString()
    process.stderr.write(err)
    // already staged (waiting on approval, or failed npm's check): a run again leaves it to whoever approves.
    if (r.exitCode !== 0 && !direct && err.includes("Cannot stage previously published version")) {
      console.log(`${dir}@${version} is already staged on npm`)
      held.push(dir)
      continue
    }
    if (r.exitCode !== 0) {
      // staging answers a refused package name with this generic 400; publishing says what it is.
      if (err.includes("Version uniqueness check failed"))
        console.error(
          `\nnpm usually means by this that it refused the name ${dir} (too similar to another package, or flagged as spam); a scoped name avoids that.`,
        )
      process.exit(r.exitCode || 1)
    }
  }
  if (!direct && !dryRun) {
    console.log(
      `\nStaged. Approve each with 2FA: npmjs.com → your packages → Staged Packages, or npm stage list, then npm stage approve <id>.` +
        `\nApprove the platform packages first, then ${NPM_PACKAGE}, which depends on them: a stage that fails npm's check holds its version.`,
    )
    if (held.length)
      console.log(
        `${held.join(", ")} ${held.length === 1 ? "was" : "were"} staged before. One that failed npm's check holds ${version} until it's rejected there; then run this again.`,
      )
  }
}

const [cmd, ...rest] = process.argv.slice(2)
const flag = (name: string) => rest.includes(name)
const option = (name: string) => {
  const i = rest.indexOf(name)
  return i >= 0 ? rest[i + 1] : undefined
}
try {
  if (cmd === "version" && rest[0]) setVersion(rest[0])
  else if (cmd === "pack") pack(flag("--allow-missing"))
  else if (cmd === "check") check()
  else if (cmd === "publish") publish(option("--tag") ?? "latest", flag("--dry-run"), flag("--direct"))
  else {
    console.error(
      "usage: bun scripts/npm.ts version <v> | pack [--allow-missing] | check | publish [--tag latest|next] [--direct] [--dry-run]",
    )
    process.exit(2)
  }
} catch (e: any) {
  console.error(e.message)
  process.exit(1)
}
