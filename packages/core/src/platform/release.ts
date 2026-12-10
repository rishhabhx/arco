/**
 * how arco is released and installed: one npm package (`arcocode`) whose `arco` command runs the
 * executable from a package per platform (`@arcocode/<platform>-<arch>[-musl]`), an optional
 * dependency npm installs only where it runs. the same platform packages are what `arco update`
 * and the install scripts download when arco wasn't installed with a package manager.
 */
import path from "node:path"
import { existsSync, readFileSync } from "node:fs"

export const NPM_PACKAGE = "arcocode"
/**
 * the platform packages' scope. unscoped platform names (`arcocode-win32-x64`) fall foul of the
 * registry's name-similarity and spam checks; scoped names don't.
 */
export const NPM_SCOPE = "@arcocode"

/** every platform arco is built for; each is one npm package. */
export const TARGETS = [
  "win32-x64",
  "win32-arm64",
  "darwin-arm64",
  "darwin-x64",
  "linux-x64",
  "linux-arm64",
  "linux-x64-musl",
  "linux-arm64-musl",
] as const
export type Target = (typeof TARGETS)[number]

export interface TargetParts {
  platform: "win32" | "darwin" | "linux"
  arch: "x64" | "arm64"
  musl: boolean
}

export function targetParts(t: Target): TargetParts {
  const [platform, arch, libc] = t.split("-") as [TargetParts["platform"], TargetParts["arch"], string | undefined]
  return { platform, arch, musl: libc === "musl" }
}

export const platformPackage = (t: Target) => `${NPM_SCOPE}/${t}`
export const exeName = (t: Target) => (targetParts(t).platform === "win32" ? "arco.exe" : "arco")

/** whether this Linux machine's C library is musl (Alpine and the like) rather than glibc. */
export function isMusl(): boolean {
  if (process.platform !== "linux") return false
  try {
    const report = (process as any).report?.getReport?.()
    if (report?.header) return !report.header.glibcVersionRuntime
  } catch {}
  if (existsSync("/etc/alpine-release")) return true
  try {
    return readFileSync("/usr/bin/ldd", "utf8").includes("musl")
  } catch {
    return false
  }
}

/** the target this machine runs, or null where arco isn't built for it. */
export function currentTarget(): Target | null {
  const t = `${process.platform}-${process.arch}${isMusl() ? "-musl" : ""}`
  return (TARGETS as readonly string[]).includes(t) ? (t as Target) : null
}

/**
 * how this arco was installed, from where its executable is, so `arco update` only updates through
 * the installer that owns it:
 *   npm / bun / pnpm / yarn  a global install by that package manager
 *   npx                      a one-off run from npx's or bunx's cache (nothing to update)
 *   project                  a package in some project's node_modules (that project pins it)
 *   managed                  another package manager's folder (Homebrew, Scoop, WinGet, a Linux distribution's
 *                            package such as the AUR's, Nix)
 *   standalone               a single executable (the install scripts, `bun run install:local`)
 *   source                   running from a checkout with bun
 */
export type InstallKind = "npm" | "bun" | "pnpm" | "yarn" | "npx" | "project" | "managed" | "standalone" | "source"

/** `npmGlobalRoot`: what `npm root --global` prints, when known; it tells npm's global folder from a project. */
export function installKind(
  exe = process.execPath,
  compiled = isCompiled(),
  npmGlobalRoot: string | null = null,
): InstallKind {
  if (!compiled) return "source"
  const p = exe.replace(/\\/g, "/").toLowerCase()
  if (p.includes("/_npx/") || p.includes("/.bun/install/cache/") || /\/bunx-[^/]*\//.test(p)) return "npx"
  if (!new RegExp(`/node_modules/${NPM_SCOPE}/[a-z0-9-]+/bin/arco(\\.exe)?$`).test(p)) {
    return managerOf(p) ? "managed" : "standalone"
  }
  if (p.includes("/.bun/install/global/")) return "bun"
  if (p.includes("/pnpm/global/")) return "pnpm"
  if (/\/yarn\/(data\/)?global\//.test(p) || p.includes("/.config/yarn/global/")) return "yarn"
  if (npmGlobalRoot) {
    const root = npmGlobalRoot.replace(/\\/g, "/").toLowerCase().replace(/\/+$/, "")
    return p.startsWith(root + "/") ? "npm" : "project"
  }
  // npm's global folder: <prefix>/lib/node_modules on Unix, %AppData%\npm\node_modules on Windows.
  return p.includes("/npm/node_modules/") || p.includes("/lib/node_modules/") ? "npm" : "project"
}

/**
 * the package manager whose folder an executable is in: its name, and the exact command that updates arco through it
 * (null when it depends on the system: a distribution's package, Nix).
 */
export function managerOf(exe: string): { name: string; command: string | null } | null {
  const p = exe.replace(/\\/g, "/").toLowerCase()
  if (/\/(cellar|homebrew|linuxbrew)\//.test(p)) return { name: "Homebrew", command: `brew upgrade ${NPM_PACKAGE}` }
  if (/\/scoop\/(apps|shims)\//.test(p)) return { name: "Scoop", command: `scoop update ${NPM_PACKAGE}` }
  if (/\/winget\/(packages|links)\//.test(p)) return { name: "WinGet", command: `winget upgrade ${WINGET_ID}` }
  if (p.startsWith("/nix/store/")) return { name: "Nix", command: null }
  // a distribution's package: the AUR's arcocode-bin (through an AUR helper), or another system package manager's.
  if (/^\/usr\/(bin|lib|libexec|share)\//.test(p)) return { name: "your system's package manager", command: null }
  return null
}

/** the WinGet package's id. */
export const WINGET_ID = "rishhabhx.arcocode"

/** running as the compiled single executable rather than from source. */
export function isCompiled(): boolean {
  return process.env.ARCO_BUILD === "compiled" || Bun.main.includes("$bunfs") || Bun.main.includes("~BUN")
}

/** the command that installs `version` with the package manager that owns this arco, if one does. */
export function packageManagerCommand(kind: InstallKind, version: string): string[] | null {
  const spec = `${NPM_PACKAGE}@${version}`
  if (kind === "npm") return ["npm", "install", "--global", spec]
  if (kind === "bun") return ["bun", "add", "--global", spec]
  if (kind === "pnpm") return ["pnpm", "add", "--global", spec]
  if (kind === "yarn") return ["yarn", "global", "add", spec]
  return null
}

/** where the standalone install scripts put arco by default. */
export const standaloneDir = (home: string) => path.join(home, ".local", "bin")

// ---------------------------------------------------------------- versions

interface Parsed {
  core: [number, number, number]
  pre: (string | number)[]
}

function parse(v: string): Parsed | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/.exec(v.trim())
  if (!m) return null
  return { core: [+m[1]!, +m[2]!, +m[3]!], pre: m[4] ? m[4].split(".").map((x) => (/^\d+$/.test(x) ? +x : x)) : [] }
}

/** semver order: -1, 0 or 1; a version that doesn't parse sorts first. */
export function compareVersions(a: string, b: string): number {
  const x = parse(a)
  const y = parse(b)
  if (!x || !y) return !x && !y ? 0 : !x ? -1 : 1
  for (let i = 0; i < 3; i++) if (x.core[i] !== y.core[i]) return x.core[i]! < y.core[i]! ? -1 : 1
  // a prerelease sorts before its release.
  if (!x.pre.length || !y.pre.length) return x.pre.length === y.pre.length ? 0 : x.pre.length ? -1 : 1
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i]
    const q = y.pre[i]
    if (p === undefined) return -1
    if (q === undefined) return 1
    if (p === q) continue
    if (typeof p === "number" && typeof q === "number") return p < q ? -1 : 1
    if (typeof p === "number") return -1
    if (typeof q === "number") return 1
    return p < q ? -1 : 1
  }
  return 0
}

export const isVersion = (v: string) => parse(v) !== null
