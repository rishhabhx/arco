/**
 * arco's entries in an agent's own config files, for agents that can't be given hooks or MCP servers
 * per run. arco owns one named entry (or a whole file of its own) and nothing else: the user's
 * entries and every other key stay as they are, a file is backed up before arco first changes it,
 * and a file arco can't parse is left alone.
 */
import path from "node:path"
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { renameRetryingSync } from "../platform/fsretry.ts"
import { parse as parseToml } from "smol-toml"
import { ArcoError } from "../protocol.ts"

export interface EntryResult {
  file: string
  ok: boolean
  changed: boolean
  error: string | null
}

export type EntryState = "installed" | "stale" | "missing" | "invalid"

export function readJson(file: string): { data: Record<string, any>; exists: boolean } {
  if (!existsSync(file)) return { data: {}, exists: false }
  const text = readFileSync(file, "utf8")
  if (!text.trim()) return { data: {}, exists: true }
  try {
    const data = JSON.parse(text)
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("not a JSON object")
    return { data, exists: true }
  } catch (e) {
    throw new ArcoError("invalid_settings", `${file} isn't valid JSON (${(e as Error).message}); arco won't change it.`)
  }
}

function writeText(file: string, text: string) {
  mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.arco-tmp`
  writeFileSync(tmp, text)
  renameRetryingSync(tmp, file)
}

function backup(file: string) {
  if (existsSync(file) && !existsSync(`${file}.arco-backup`)) copyFileSync(file, `${file}.arco-backup`)
}

/** Set (or with null, remove) the value at one key path of a JSON file. Returns whether it changed. */
export function setJsonKey(file: string, at: string[], value: unknown | null): boolean {
  const { data } = readJson(file)
  let parent: Record<string, any> = data
  for (const k of at.slice(0, -1)) {
    if (!parent[k] || typeof parent[k] !== "object" || Array.isArray(parent[k])) {
      if (value === null) return false
      parent[k] = {}
    }
    parent = parent[k]
  }
  const key = at[at.length - 1]!
  if (value === null ? !(key in parent) : JSON.stringify(parent[key]) === JSON.stringify(value)) return false
  if (value === null) delete parent[key]
  else parent[key] = value
  backup(file)
  writeText(file, JSON.stringify(data, null, 2) + "\n")
  return true
}

export function jsonKeyState(
  file: string,
  at: string[],
  want: unknown,
): { file: string; state: EntryState; error?: string } {
  try {
    let v: any = readJson(file).data
    for (const k of at) v = v && typeof v === "object" ? v[k] : undefined
    return {
      file,
      state: v === undefined ? "missing" : JSON.stringify(v) === JSON.stringify(want) ? "installed" : "stale",
    }
  } catch (e) {
    return { file, state: "invalid", error: (e as Error).message }
  }
}

/** A whole file that is arco's own (e.g. one file in a folder the agent reads every file of). */
export function setOwnFile(file: string, content: string | null): boolean {
  const now = existsSync(file) ? readFileSync(file, "utf8") : null
  if (now === content) return false
  if (content === null) {
    rmSync(file, { force: true })
    return now !== null
  }
  writeText(file, content)
  return true
}

/**
 * One TOML table of arco's in a config file the user also edits (comments and layout kept): the
 * table `[name]` with these key = value lines, replaced in place or appended. null removes it.
 */
export function setTomlTable(file: string, name: string, lines: string[] | null): boolean {
  const text = existsSync(file) ? readFileSync(file, "utf8") : ""
  try {
    parseToml(text)
  } catch (e) {
    throw new ArcoError("invalid_settings", `${file} isn't valid TOML (${(e as Error).message}); arco won't change it.`)
  }
  const eol = text.includes("\r\n") ? "\r\n" : "\n"
  const rows = text.split(/\r?\n/)
  const header = `[${name}]`
  const start = rows.findIndex((r) => r.trim() === header)
  let end = start
  if (start >= 0) {
    end = start + 1
    // The table runs to the next table header (its own sub-tables included) or the end of the file.
    while (end < rows.length && !/^\s*\[/.test(rows[end]!)) end++
    while (end < rows.length && rows[end]!.trim().startsWith(`[${name}.`)) {
      end++
      while (end < rows.length && !/^\s*\[/.test(rows[end]!)) end++
    }
    // Keep the blank lines that separate it from what follows.
    while (end > start + 1 && !rows[end - 1]!.trim()) end--
  }
  const block = lines === null ? [] : [header, ...lines]
  // Removed: the blank lines that separated it go too, so one gap is left where there were two.
  if (start >= 0 && lines === null && (start === 0 || !rows[start - 1]!.trim())) {
    while (end < rows.length - 1 && !rows[end]!.trim()) end++
  }
  let next: string[]
  if (start >= 0) {
    next = [...rows.slice(0, start), ...block, ...rows.slice(end)]
    while (lines === null && next.length >= 2 && !next[next.length - 1]!.trim() && !next[next.length - 2]!.trim())
      next.pop()
  } else if (lines === null) return false
  else {
    const body = rows.slice()
    while (body.length && !body[body.length - 1]!.trim()) body.pop()
    next = [...body, ...(body.length ? [""] : []), ...block, ""]
  }
  const out = next.join(eol)
  if (out === text) return false
  parseToml(out) // never write a file the agent couldn't read
  backup(file)
  writeText(file, out)
  return true
}

export function tomlTableState(
  file: string,
  at: string[],
  want: Record<string, unknown>,
): { file: string; state: EntryState; error?: string } {
  try {
    let v: any = existsSync(file) ? parseToml(readFileSync(file, "utf8")) : {}
    for (const k of at) v = v && typeof v === "object" ? v[k] : undefined
    if (v === undefined) return { file, state: "missing" }
    const same = Object.entries(want).every(([k, w]) => JSON.stringify(v[k]) === JSON.stringify(w))
    return { file, state: same ? "installed" : "stale" }
  } catch (e) {
    return { file, state: "invalid", error: (e as Error).message }
  }
}

export function tryEntry(file: string, f: () => boolean): EntryResult {
  try {
    return { file, ok: true, changed: f(), error: null }
  } catch (e) {
    return { file, ok: false, changed: false, error: (e as Error).message }
  }
}
