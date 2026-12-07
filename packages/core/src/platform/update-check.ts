/**
 * whether a newer arco is out, for the dashboard to say so: the npm registry is asked for arco's latest version at most
 * every six hours, and the answer is kept in ~/.arco/update-check.json with what was said to it on the update screen
 * (not now: ask again tomorrow; skip this version). the request names the package and nothing else. [updates] check =
 * false, or ARCO_NO_UPDATE_CHECK, turns it off.
 *
 * it also tells when the arco on disk is newer than the one running (updated from another terminal, or on its own),
 * so the dashboard can offer to restart on it.
 */
import path from "node:path"
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { ArcoError } from "../protocol.ts"
import { VERSION } from "../version.ts"
import { paths } from "./paths.ts"
import { loadUserConfig, type UserConfig } from "./config.ts"
import { capture } from "./capture.ts"
import {
  compareVersions,
  isCompiled,
  isVersion,
  NPM_PACKAGE,
  packageManagerCommand,
  type InstallKind,
} from "./release.ts"
import { registryUrl } from "./update.ts"
import { netReason } from "./download.ts"

/** how long a check's answer stands before the registry is asked again. */
export const CHECK_EVERY_MS = 6 * 3600_000
/** "not now" on the update screen: it isn't shown again on its own for this long. */
export const LATER_MS = 24 * 3600_000

interface Saved {
  /** the registry's latest version, and when it said so. */
  latest?: string
  checkedAt?: number
  /** a version the user said to skip: the screen doesn't come up for it. */
  skipped?: string
  /** when the user said "not now". */
  laterAt?: number
}

const file = () => path.join(paths.home, "update-check.json")

function readSaved(): Saved {
  try {
    const s = JSON.parse(readFileSync(file(), "utf8"))
    return s && typeof s === "object" ? s : {}
  } catch {
    return {}
  }
}

function save(patch: Saved) {
  try {
    mkdirSync(paths.home, { recursive: true })
    writeFileSync(file(), JSON.stringify({ ...readSaved(), ...patch }, null, 2))
  } catch {} // only a cache: the next check asks again
}

/** whether arco looks for newer versions at all. */
export function updateChecksOn(cfg: UserConfig = loadUserConfig()): boolean {
  return !process.env.ARCO_NO_UPDATE_CHECK && cfg.updates?.check !== false
}

export interface Newer {
  /** the arco running. */
  current: string
  /** the registry's latest, when known. */
  latest: string | null
  /** latest is newer than the arco running. */
  newer: boolean
  checkedAt: number | null
  /** the user said to skip this version. */
  skipped: boolean
}

/** what the last check found, without asking again. */
export function knownUpdate(s: Saved = readSaved()): Newer {
  const latest = typeof s.latest === "string" && isVersion(s.latest) ? s.latest : null
  return {
    current: VERSION,
    latest,
    newer: latest !== null && compareVersions(latest, VERSION) > 0,
    checkedAt: typeof s.checkedAt === "number" ? s.checkedAt : null,
    skipped: latest !== null && s.skipped === latest,
  }
}

/** asks the registry for arco's latest version, unless it was asked less than six hours ago (`force`: ask anyway). */
export async function checkForUpdate(opts: { force?: boolean; timeoutMs?: number } = {}): Promise<Newer> {
  const s = readSaved()
  if (!opts.force && s.checkedAt && Date.now() - s.checkedAt < CHECK_EVERY_MS && s.latest) return knownUpdate(s)
  let res: Response
  try {
    res = await fetch(`${registryUrl()}/${NPM_PACKAGE}/latest`, {
      signal: AbortSignal.timeout(opts.timeoutMs ?? 8000),
    })
  } catch (e: any) {
    throw new ArcoError("registry_unreachable", `Couldn't reach the npm registry (${registryUrl()}): ${netReason(e)}.`)
  }
  if (!res.ok) throw new ArcoError("registry_error", `The npm registry answered ${res.status} for ${NPM_PACKAGE}.`)
  const latest = ((await res.json().catch(() => null)) as { version?: unknown } | null)?.version
  if (typeof latest !== "string" || !isVersion(latest))
    throw new ArcoError("registry_error", `The npm registry gave no version for ${NPM_PACKAGE}.`)
  save({ latest, checkedAt: Date.now() })
  return knownUpdate()
}

/** whether the update screen should come up on its own for what a check found. */
export function updateOfferDue(n: Newer, now = Date.now(), s: Saved = readSaved()): boolean {
  if (!n.newer || n.skipped) return false
  return !(typeof s.laterAt === "number" && now - s.laterAt < LATER_MS)
}

/** "not now": the screen waits a day before coming up again (the header still says one is out). */
export function updateLater(now = Date.now()) {
  save({ laterAt: now })
}

/** "skip this version": the screen doesn't come up for it; a later one brings it back. */
export function skipVersion(version: string) {
  save({ skipped: version })
}

/** how a newer arco gets installed here: by arco itself (arco update), or a command for its owner to run. */
export function howToUpdate(install: InstallKind, version: string): { self: boolean; command: string } {
  const pm = packageManagerCommand(install, version)
  if (pm || install === "standalone") return { self: true, command: "arco update" }
  if (install === "source") return { self: false, command: "git pull" }
  if (install === "npx") return { self: false, command: `npx ${NPM_PACKAGE}@${version}` }
  if (install === "project") return { self: false, command: `npm install ${NPM_PACKAGE}@${version}` }
  return { self: false, command: "the package manager that installed it" }
}

let started: { exe: string; mtimeMs: number } | null = null

/**
 * the version of the arco executable on disk when it isn't the one this process started from (another terminal
 * updated it), else null. it reads the file's time first and asks the executable only when that changed.
 */
export async function onDiskVersion(exe = process.execPath): Promise<string | null> {
  if (!isCompiled()) return null
  let mtimeMs: number
  try {
    mtimeMs = statSync(exe).mtimeMs
  } catch {
    return null
  }
  started ??= { exe, mtimeMs }
  if (started.exe !== exe || started.mtimeMs === mtimeMs) return null
  try {
    const r = await capture([exe, "--version"], { timeoutMs: 10_000 })
    const v = r.out.trim()
    return r.code === 0 && isVersion(v) && v !== VERSION ? v : null
  } catch {
    return null
  }
}

/** notes when this process started from its executable, for onDiskVersion to compare with. */
export function noteStartedExecutable(exe = process.execPath) {
  if (started || !isCompiled()) return
  try {
    started = { exe, mtimeMs: statSync(exe).mtimeMs }
  } catch {}
}
