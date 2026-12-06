/** a skill's files, their hash and copy, and the lock files that pin what's installed (the skills-lock.json format). */
import path from "node:path"
import { createHash, randomBytes } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  openSync,
  closeSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
  copyFileSync,
} from "node:fs"
import { ArcoError } from "../protocol.ts"
import { isBusy, removeRetrying, renameRetrying } from "../platform/fsretry.ts"
import type { LockShape } from "./skill-model.ts"

// ---------------------------------------------------------------- content hash (skills-lock.json v2)

export const EXCLUDED_FILES = new Set(["metadata.json"])

export const EXCLUDED_DIRS = new Set([".git", "__pycache__", "__pypackages__"])

/** a skill's files as the installer writes them: relative `/` paths, excluded names left out. */
export function skillFiles(dir: string): { rel: string; abs: string }[] {
  const out: { rel: string; abs: string }[] = []
  const walk = (d: string, prefix: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const abs = path.join(d, e.name)
      if (e.isDirectory()) {
        if (!EXCLUDED_DIRS.has(e.name)) walk(abs, `${prefix}${e.name}/`)
      } else if (e.isFile() && !EXCLUDED_FILES.has(e.name)) out.push({ rel: prefix + e.name, abs })
    }
  }
  walk(dir, "")
  return out
}

/**
 * the skills tool's computedHash: files sorted by the UTF-8 bytes of their paths, each hashed as
 * `path NUL length NUL content`, with CRLF turned into LF in text files (those without a NUL byte).
 */
export function skillHash(dir: string): string {
  const entries = skillFiles(dir).map((f) => {
    let content: Buffer = readFileSync(f.abs)
    if (!content.includes(0) && content.includes("\r\n"))
      content = Buffer.from(content.toString("latin1").replaceAll("\r\n", "\n"), "latin1")
    return { path: Buffer.from(f.rel, "utf8"), content }
  })
  entries.sort((a, b) => Buffer.compare(a.path, b.path))
  const h = createHash("sha256")
  for (const e of entries) {
    h.update(e.path)
    h.update("\0")
    h.update(String(e.content.length))
    h.update("\0")
    h.update(e.content)
  }
  return h.digest("hex")
}

/** a copy being written, beside the folder it will replace; never a skill of its own. */
export const isPartialCopy = (name: string) => /\.arco-[0-9a-f]{8}$/.test(name)

export function copyFiles(src: string, dest: string) {
  for (const f of skillFiles(src)) {
    const to = path.join(dest, ...f.rel.split("/"))
    mkdirSync(path.dirname(to), { recursive: true })
    copyFileSync(f.abs, to)
  }
}

/**
 * copies a skill's files to `dest` (replacing it), as the installer writes them: into a folder
 * beside it, renamed into place. when Windows keeps refusing the rename (something holds the new
 * folder open), the files are copied straight into `dest` instead.
 */
export async function copySkill(src: string, dest: string) {
  const tmp = `${dest}.arco-${randomBytes(4).toString("hex")}`
  const busy = () =>
    new ArcoError(
      "folder_busy",
      `Windows kept ${dest} busy (an editor, git or an antivirus scan had it open), so the skill wasn't copied. Try again in a moment.`,
    )
  mkdirSync(tmp, { recursive: true })
  try {
    copyFiles(src, tmp)
    await removeRetrying(dest)
  } catch (e) {
    await removeRetrying(tmp).catch(() => {})
    throw isBusy(e) ? busy() : e
  }
  try {
    await renameRetrying(tmp, dest)
    return
  } catch (e) {
    if (!isBusy(e)) {
      await removeRetrying(tmp).catch(() => {})
      throw e
    }
  }
  try {
    copyFiles(tmp, dest)
  } catch (e) {
    await removeRetrying(dest).catch(() => {})
    throw isBusy(e) ? busy() : e
  } finally {
    await removeRetrying(tmp).catch(() => {})
  }
}

export function readLock<E>(file: string, version: number): LockShape<E> {
  if (!existsSync(file)) return { version, skills: {} }
  let data: any
  try {
    data = JSON.parse(readFileSync(file, "utf8"))
  } catch (e) {
    throw new ArcoError("invalid_lock", `${file} isn't valid JSON (${(e as Error).message}); arco won't change it.`)
  }
  if (!data || typeof data.version !== "number" || !data.skills || typeof data.skills !== "object") {
    throw new ArcoError("invalid_lock", `${file} has no version and skills; arco won't change it.`)
  }
  return data
}

/** keys sorted at every level, as the skills tool writes them, so diffs stay small. */
export function stringifyLock(lock: unknown): string {
  return JSON.stringify(
    lock,
    (_, v) =>
      v && typeof v === "object" && !Array.isArray(v)
        ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
        : v,
    2,
  )
}

/**
 * reads, changes and writes a lock while holding `<file>.lock`, the mutex the skills tool uses too,
 * so neither drops the other's change. the write is atomic (a temp file renamed over it).
 */
export async function updateLock<E, T>(file: string, version: number, change: (lock: LockShape<E>) => T): Promise<T> {
  mkdirSync(path.dirname(file), { recursive: true })
  const mutex = `${path.resolve(file)}.lock`
  const deadline = Date.now() + 10_000
  for (;;) {
    try {
      closeSync(openSync(mutex, "wx"))
      break
    } catch (e: any) {
      if (e?.code !== "EEXIST" && !(process.platform === "win32" && (e?.code === "EPERM" || e?.code === "EBUSY")))
        throw e
      const st = (() => {
        try {
          return statSync(mutex)
        } catch {
          return null
        }
      })()
      // held longer than any read-and-write takes: left by a process that died.
      if (st && Date.now() - st.mtimeMs > 5_000) {
        rmSync(mutex, { force: true })
        continue
      }
      if (Date.now() > deadline) throw new ArcoError("lock_busy", `${file} is being changed by another process.`)
      await Bun.sleep(20 + Math.random() * 20)
    }
  }
  try {
    const lock = readLock<E>(file, version)
    const result = change(lock)
    let target = file
    try {
      target = realpathSync(file)
    } catch {}
    const tmp = `${target}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`
    writeFileSync(tmp, stringifyLock(lock) + "\n")
    try {
      await renameRetrying(tmp, target)
    } catch (e) {
      rmSync(tmp, { force: true })
      if (isBusy(e))
        throw new ArcoError(
          "lock_busy",
          `Windows kept ${file} busy (another program had it open), so it wasn't changed. Try again in a moment.`,
        )
      throw e
    }
    return result
  } finally {
    rmSync(mutex, { force: true })
  }
}
