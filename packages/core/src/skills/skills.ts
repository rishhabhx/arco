/**
 * Agent Skills (SKILL.md folders, agentskills.io) for every agent, machine-wide and per project, laid
 * out and locked the way the `skills` tool behind skills.sh does it, so both manage the same installs:
 *
 *   global   ~/.agents/skills/<name>                  read by Codex, OpenCode, Gemini CLI, fx, Grok
 *            ~/.claude/skills/<name>        → link   Claude Code, and each of arco's Claude accounts
 *            ~/.gemini/config/skills/<name> → link   Antigravity (it doesn't read ~/.agents globally)
 *            ~/.agents/.skill-lock.json              where each came from ($XDG_STATE_HOME/skills/)
 *   project  <root>/.agents/skills/<name>             committed; Codex, OpenCode, Gemini, agy, fx
 *            <root>/.claude/skills/<name>   → link   Claude Code (Grok reads Claude's folders too)
 *            <root>/skills-lock.json                 committed: source, commit and content hash
 *
 * Links are junctions on Windows and relative symlinks elsewhere; only links arco or the skills tool
 * would make are ever replaced or removed, never a folder of the user's own. Fetching, the security
 * audits and the sources themselves are in skillsource.ts.
 */
import path from "node:path"
import os from "node:os"
import { createHash, randomBytes } from "node:crypto"
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  closeSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  copyFileSync,
  type Dirent,
} from "node:fs"
import { ArcoError } from "../protocol.ts"
import { isBusy, removeRetrying, renameRetrying } from "../platform/fsretry.ts"
import { geminiHome } from "../agents/antigravity.ts"

export type SkillScope = "global" | "project"

/** A SKILL.md folder found in a source or on disk. */
export interface SkillMeta {
  /** Its name (frontmatter `name`, as the skills tool turns it into a folder name). */
  name: string
  description: string
  license: string | null
  /** metadata.internal: left out unless asked for by name. */
  internal: boolean
  /** The folder, absolute. */
  dir: string
  /** SKILL.md's path within its source, `/`-separated (the lock's skillPath). */
  path: string
}

export type SkillState = "tracked" | "modified" | "untracked" | "missing"

export interface SkillLink {
  agent: "claude" | "antigravity"
  /** The arco account whose profile it's in; null for the agent's own folder. */
  account: string | null
  path: string
  ok: boolean
}

export interface InstalledSkill {
  name: string
  description: string | null
  scope: SkillScope
  dir: string
  source: string | null
  sourceType: string | null
  ref: string | null
  commit: string | null
  /** tracked: as installed; modified: its files changed since (project skills only); untracked: no
   * lock entry (put there by hand); missing: in the lock but not on disk. */
  state: SkillState
  links: SkillLink[]
}

// ---------------------------------------------------------------- where things are

/** ~/.agents (ARCO_AGENTS_DIR moves it; tests use that so they never touch the real one). */
export function agentsDir(): string {
  return process.env.ARCO_AGENTS_DIR || path.join(os.homedir(), ".agents")
}

export function globalSkillsDir(): string {
  return path.join(agentsDir(), "skills")
}

export function globalLockPath(): string {
  const xdg = process.env.XDG_STATE_HOME
  return xdg ? path.join(xdg, "skills", ".skill-lock.json") : path.join(agentsDir(), ".skill-lock.json")
}

export function projectLockPath(root: string): string {
  return path.join(root, "skills-lock.json")
}

export function projectSkillsDir(root: string): string {
  return path.join(root, ".agents", "skills")
}

export function claudeHome(): string {
  return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude")
}

/** Folders that get a link to each skill, for agents that don't read the shared folder there. */
export function linkTargets(
  scope: SkillScope,
  root: string | null,
  claudeProfiles: { account: string; dir: string }[],
): { agent: SkillLink["agent"]; account: string | null; dir: string }[] {
  const out: { agent: SkillLink["agent"]; account: string | null; dir: string }[] = []
  // Only for an agent that's set up here: a folder arco would otherwise create for nothing.
  const claudeHere = existsSync(claudeHome())
  if (scope === "project") {
    if (root && claudeHere) out.push({ agent: "claude", account: null, dir: path.join(root, ".claude", "skills") })
    return out
  }
  if (claudeHere) out.push({ agent: "claude", account: null, dir: path.join(claudeHome(), "skills") })
  for (const p of claudeProfiles) out.push({ agent: "claude", account: p.account, dir: path.join(p.dir, "skills") })
  if (existsSync(geminiHome()))
    out.push({ agent: "antigravity", account: null, dir: path.join(geminiHome(), "config", "skills") })
  return out
}

// ---------------------------------------------------------------- SKILL.md

/** The folder name the skills tool gives a skill name. */
export function sanitizeName(name: string): string {
  const s = name
    .toLowerCase()
    .replace(/[^a-z0-9._]+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "")
  return s.slice(0, 255) || "unnamed-skill"
}

const ESCAPES =
  /\x1b\][\s\S]*?(?:\x07|\x1b\\)|\x1b[P^_][\s\S]*?\x1b\\|\x1b\[[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]|\x1b[\x20-\x7e]|[\x80-\x9f]|[\x00-\x08\x0b-\x1f\x7f]/g
/** Text from a skill shown in a terminal: no escape sequences, one line. */
export function cleanText(s: string): string {
  return s
    .replace(ESCAPES, "")
    .replace(/[\r\n]+/g, " ")
    .trim()
}

export function parseFrontmatter(raw: string): Record<string, unknown> {
  const m = /^﻿?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw)
  if (!m) return {}
  try {
    const data = Bun.YAML.parse(m[1]!)
    if (data && typeof data === "object" && !Array.isArray(data)) return data as Record<string, unknown>
  } catch {}
  return looseFrontmatter(m[1]!)
}

/**
 * Top-level `key: value` lines, for frontmatter strict YAML rejects (an unquoted description with
 * ": " in it, which many skills have): the rest of the line is the value, a `>` or `|` block its
 * indented lines, and quotes around it are dropped.
 */
function looseFrontmatter(text: string): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([A-Za-z0-9_-]+):\s?(.*)$/.exec(lines[i]!)
    if (!kv) continue
    let value = kv[2]!.trim()
    if (/^[>|][-+]?$/.test(value)) {
      const block: string[] = []
      while (i + 1 < lines.length && (/^\s+\S/.test(lines[i + 1]!) || !lines[i + 1]!.trim()))
        block.push(lines[++i]!.trim())
      value = block.join(value.startsWith(">") ? " " : "\n").trim()
    } else if (!value) continue
    else if (/^(["']).*\1$/.test(value)) value = value.slice(1, -1)
    out[kv[1]!] = value
  }
  return out
}

/** The skill in `dir`, or null when it has no SKILL.md, or one without a name or description. */
export function readSkill(dir: string, root: string): SkillMeta | null {
  const file = path.join(dir, "SKILL.md")
  let raw: string
  try {
    raw = readFileSync(file, "utf8")
  } catch {
    return null
  }
  const data = parseFrontmatter(raw)
  const name = typeof data.name === "string" ? cleanText(data.name) : ""
  const description = typeof data.description === "string" ? cleanText(data.description) : ""
  if (!name || !description) return null
  const meta = data.metadata && typeof data.metadata === "object" ? (data.metadata as Record<string, unknown>) : {}
  return {
    name: sanitizeName(name),
    description,
    license: typeof data.license === "string" ? cleanText(data.license) : null,
    internal: meta.internal === true,
    dir,
    path: path.relative(root, file).split(path.sep).join("/"),
  }
}

const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", "__pycache__"])

/**
 * The skills in a source checkout: a SKILL.md at its root, under skills/ (and its .curated,
 * .experimental and .system folders), in agents' skill folders, anywhere up to five levels down.
 * A skill's own subfolders aren't searched; the first of two skills with one name wins.
 */
export function discoverSkills(root: string, subpath: string | null = null): SkillMeta[] {
  const start = subpath ? path.join(root, subpath) : root
  const found: SkillMeta[] = []
  const seen = new Set<string>()
  const add = (dir: string) => {
    const s = readSkill(dir, root)
    if (!s || seen.has(s.name)) return Boolean(s)
    seen.add(s.name)
    found.push(s)
    return true
  }
  if (add(start)) return found
  const walk = (dir: string, depth: number) => {
    if (depth > 5) return
    let entries: Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    // skills/ first, so a collection's own skills win over copies elsewhere in it.
    entries.sort((a, b) => (a.name === "skills" ? -1 : b.name === "skills" ? 1 : a.name.localeCompare(b.name)))
    for (const e of entries) {
      if (!e.isDirectory() || SKIP_DIRS.has(e.name)) continue
      const sub = path.join(dir, e.name)
      if (!add(sub)) walk(sub, depth + 1)
    }
  }
  walk(start, 1)
  return found
}

// ---------------------------------------------------------------- content hash (skills-lock.json v2)

const EXCLUDED_FILES = new Set(["metadata.json"])
const EXCLUDED_DIRS = new Set([".git", "__pycache__", "__pypackages__"])

/** A skill's files as the installer writes them: relative `/` paths, excluded names left out. */
function skillFiles(dir: string): { rel: string; abs: string }[] {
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
 * The skills tool's computedHash: files sorted by the UTF-8 bytes of their paths, each hashed as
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

/** A copy being written, beside the folder it will replace; never a skill of its own. */
const isPartialCopy = (name: string) => /\.arco-[0-9a-f]{8}$/.test(name)

function copyFiles(src: string, dest: string) {
  for (const f of skillFiles(src)) {
    const to = path.join(dest, ...f.rel.split("/"))
    mkdirSync(path.dirname(to), { recursive: true })
    copyFileSync(f.abs, to)
  }
}

/**
 * Copies a skill's files to `dest` (replacing it), as the installer writes them: into a folder
 * beside it, renamed into place. When Windows keeps refusing the rename (something holds the new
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

// ---------------------------------------------------------------- lock files

export interface GlobalLockEntry {
  source: string
  sourceType: string
  sourceUrl: string
  ref?: string
  commit?: string
  skillPath?: string
  skillName?: string
  /** The skill folder's git tree id. */
  skillFolderHash: string
  installedAt: string
  updatedAt: string
  [k: string]: unknown
}

export interface ProjectLockEntry {
  source: string
  sourceUrl?: string
  ref?: string
  commit?: string
  sourceType: string
  skillPath?: string
  skillName?: string
  computedHash: string
  [k: string]: unknown
}

interface LockShape<E> {
  version: number
  skills: Record<string, E>
  [k: string]: unknown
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

/** Keys sorted at every level, as the skills tool writes them, so diffs stay small. */
function stringifyLock(lock: unknown): string {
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
 * Reads, changes and writes a lock while holding `<file>.lock`, the mutex the skills tool uses too,
 * so neither drops the other's change. The write is atomic (a temp file renamed over it).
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
      // Held longer than any read-and-write takes: left by a process that died.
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

// ---------------------------------------------------------------- links

function lstatOrNull(p: string) {
  try {
    return lstatSync(p)
  } catch {
    return null
  }
}

function samePath(a: string, b: string) {
  const n = (p: string) => (process.platform === "linux" ? path.resolve(p) : path.resolve(p).toLowerCase())
  return n(a) === n(b)
}

/** Where a link points, resolved; null when `p` isn't a link. */
function linkTarget(p: string): string | null {
  const st = lstatOrNull(p)
  if (!st?.isSymbolicLink()) return null
  try {
    return path.resolve(path.dirname(p), readlinkSync(p))
  } catch {
    return null
  }
}

// ---------------------------------------------------------------- links git can share

export type LinkKind = "symlink" | "junction"
let symlinksWork = false

/**
 * The links a project's skills get. Symlinks everywhere but Windows, where making one takes
 * Developer Mode (or an administrator); without it, junctions. Git doesn't keep a junction as a
 * link: it reads through it as a folder and would commit a second copy of the skill. So a junction
 * stays out of git on that machine, and each clone makes its own with `arco skills restore`.
 * ARCO_LINKS=junction makes junctions even where symlinks work (tests).
 */
export function linkKind(): LinkKind {
  if (process.platform !== "win32") return "symlink"
  if (process.env.ARCO_LINKS === "junction") return "junction"
  if (symlinksWork) return "symlink"
  // Asked each time until it works: Developer Mode can be turned on while the daemon runs.
  const dir = mkdtempSync(path.join(os.tmpdir(), "arco-link-"))
  try {
    symlinkSync("target", path.join(dir, "link"), "dir")
    symlinksWork = true
  } catch {
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  return symlinksWork ? "symlink" : "junction"
}

/** Whether Windows' Developer Mode is on; null elsewhere, or when it can't be read. */
export function developerMode(): boolean | null {
  if (process.platform !== "win32") return null
  try {
    const r = Bun.spawnSync(
      [
        "reg",
        "query",
        "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\AppModelUnlock",
        "/v",
        "AllowDevelopmentWithoutDevLicense",
      ],
      { stdout: "pipe", stderr: "ignore", windowsHide: true },
    )
    if (r.exitCode !== 0) return false
    return /REG_DWORD\s+0x0*1\b/i.test(r.stdout.toString())
  } catch {
    return null
  }
}

/** Opens Windows Settings where Developer Mode is turned on (System > Advanced > For developers). */
export function openDeveloperSettings(): boolean {
  if (process.platform !== "win32") return false
  try {
    Bun.spawn(["explorer.exe", "ms-settings:developers"], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      windowsHide: true,
    })
    return true
  } catch {
    return false
  }
}

/** A link git keeps as one: a symlink to a relative path (a junction holds an absolute one). */
function isShareableLink(p: string): boolean {
  try {
    return lstatSync(p).isSymbolicLink() && !path.isAbsolute(readlinkSync(p))
  } catch {
    return false
  }
}

/**
 * Points `link` at `target`: a relative symlink, or a junction on Windows (always for the machine's
 * own folders, which aren't shared; for a project's, when symlinks can't be made). A link already
 * there is replaced; a real folder or file (one of the user's own) is left alone and reported.
 */
export function makeLink(
  target: string,
  link: string,
  opts: { shared?: boolean } = {},
): { ok: boolean; error: string | null } {
  const st = lstatOrNull(link)
  if (st && !st.isSymbolicLink())
    return { ok: false, error: `${link} is ${st.isDirectory() ? "a folder" : "a file"} of its own; arco left it alone` }
  try {
    mkdirSync(path.dirname(link), { recursive: true })
    if (st) unlinkSync(link)
    if (process.platform === "win32" && !(opts.shared && linkKind() === "symlink"))
      symlinkSync(path.resolve(target), link, "junction")
    else {
      let dir = path.dirname(link)
      let to = target
      try {
        dir = realpathSync(dir)
        to = realpathSync(target)
      } catch {}
      // Native separators: git records a Windows symlink's target with / for every platform.
      symlinkSync(path.relative(dir, to), link, process.platform === "win32" ? "dir" : undefined)
    }
    return { ok: true, error: null }
  } catch (e) {
    return { ok: false, error: (e as Error).message }
  }
}

function gitIn(root: string, args: string[]): { ok: boolean; out: string } {
  try {
    const r = Bun.spawnSync(["git", ...args], {
      cwd: root,
      stdout: "pipe",
      stderr: "ignore",
      stdin: "ignore",
      windowsHide: true,
    })
    return { ok: r.exitCode === 0, out: r.stdout.toString().trim() }
  } catch {
    return { ok: false, out: "" }
  }
}

const EXCLUDE_BEGIN = "# arco: skill links git can't keep on this machine (junctions; see arco skills links)"
const EXCLUDE_END = "# arco: end"

/**
 * Keeps a project path out of git on this machine only, in .git/info/exclude (never committed), or
 * lets it back in. For junctions: git would commit what they point at as a second copy.
 */
export function keepOutOfGit(root: string, rel: string, keep: boolean) {
  const at = gitIn(root, ["rev-parse", "--git-path", "info/exclude"])
  if (!at.ok || !at.out) return
  const file = path.resolve(root, at.out)
  const text = existsSync(file) ? readFileSync(file, "utf8") : ""
  const lines = text.split(/\r?\n/)
  const b = lines.indexOf(EXCLUDE_BEGIN)
  const e = b < 0 ? -1 : lines.indexOf(EXCLUDE_END, b)
  const ours = new Set(b < 0 || e < 0 ? [] : lines.slice(b + 1, e).filter(Boolean))
  const entry = `/${rel.split(path.sep).join("/")}/`
  if (ours.has(entry) === keep) return
  if (keep) ours.add(entry)
  else ours.delete(entry)
  const rest = b < 0 || e < 0 ? lines : [...lines.slice(0, b), ...lines.slice(e + 1)]
  while (rest.length && !rest[rest.length - 1]!.trim()) rest.pop()
  const block = ours.size ? [EXCLUDE_BEGIN, ...[...ours].sort(), EXCLUDE_END] : []
  const out = [...rest, ...(rest.length && block.length ? [""] : []), ...block]
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, out.length ? out.join("\n") + "\n" : "")
}

/** Removes `link` if it's a link to `target` (or a broken one); anything else stays. */
export function removeLink(link: string, target: string): boolean {
  const to = linkTarget(link)
  if (to === null) return false
  if (!samePath(to, target) && existsSync(link)) return false
  try {
    unlinkSync(link)
    return true
  } catch {
    return false
  }
}

function linkState(link: string, target: string): boolean {
  const to = linkTarget(link)
  if (to === null) return false
  try {
    return samePath(realpathSync(link), realpathSync(target))
  } catch {
    return false
  }
}

// ---------------------------------------------------------------- what's installed

/** The machine's skills, or one project's (with its root). */
export type ScopeRef = { claudeProfiles: { account: string; dir: string }[] } & (
  | { scope: "global"; root: null }
  | { scope: "project"; root: string }
)

export function skillsDirOf(ref: ScopeRef): string {
  if (ref.scope === "global") return globalSkillsDir()
  if (!ref.root)
    throw new ArcoError(
      "not_in_project",
      "Not in a project: project skills go in a repository's .agents/skills.",
      "arco skills ls --global",
    )
  return projectSkillsDir(ref.root)
}

function lockOf(ref: ScopeRef) {
  return ref.scope === "global"
    ? readLock<GlobalLockEntry>(globalLockPath(), 3)
    : readLock<ProjectLockEntry>(projectLockPath(ref.root!), 2)
}

export function listSkills(ref: ScopeRef): InstalledSkill[] {
  const dir = skillsDirOf(ref)
  const lock = lockOf(ref)
  const names = new Set<string>(Object.keys(lock.skills))
  if (existsSync(dir))
    for (const e of readdirSync(dir, { withFileTypes: true }))
      if ((e.isDirectory() || e.isSymbolicLink()) && !isPartialCopy(e.name)) names.add(e.name)
  const targets = linkTargets(ref.scope, ref.root, ref.claudeProfiles)
  const out: InstalledSkill[] = []
  for (const name of [...names].sort()) {
    const sdir = path.join(dir, name)
    const entry = lock.skills[name] as (GlobalLockEntry & ProjectLockEntry) | undefined
    const here = existsSync(path.join(sdir, "SKILL.md"))
    if (!entry && !here) continue
    const meta = here ? readSkill(sdir, dir) : null
    let state: SkillState = !entry ? "untracked" : !here ? "missing" : "tracked"
    if (state === "tracked" && ref.scope === "project") {
      const want = entry!.computedHash
      if (!want || skillHash(sdir) !== want) state = "modified"
    }
    out.push({
      name,
      description: meta?.description ?? null,
      scope: ref.scope,
      dir: sdir,
      source: entry?.source ?? null,
      sourceType: entry?.sourceType ?? null,
      ref: entry?.ref ?? null,
      commit: entry?.commit ?? null,
      state,
      links: targets.map((t) => ({
        agent: t.agent,
        account: t.account,
        path: path.join(t.dir, name),
        ok: linkState(path.join(t.dir, name), sdir),
      })),
    })
  }
  return out
}

/**
 * Makes the links a skill should have; returns them with how each went. A project's are made to be
 * shared through git: a relative symlink where it can be, else a junction kept out of git here.
 */
export function linkSkill(ref: ScopeRef, name: string): SkillLink[] {
  const sdir = path.join(skillsDirOf(ref), name)
  const shared = ref.scope === "project" && process.platform === "win32"
  const kind = shared ? linkKind() : null
  return linkTargets(ref.scope, ref.root, ref.claudeProfiles).map((t) => {
    const link = path.join(t.dir, name)
    // On Windows a project's junction becomes a symlink once symlinks can be made.
    const right = linkState(link, sdir) && (!shared || kind === "junction" || isShareableLink(link))
    const r = right ? { ok: true } : makeLink(sdir, link, { shared: ref.scope === "project" })
    if (shared && r.ok) keepOutOfGit(ref.root!, path.relative(ref.root!, link), !isShareableLink(link))
    return { agent: t.agent, account: t.account, path: link, ok: r.ok }
  })
}

export interface LinkRepair {
  name: string
  /** linked: made; symlink: a junction made a symlink; copy: a copy of the skill made a link; from-git:
   * a link git had checked out as a file made a link again; left: not changed (see detail). */
  what: "linked" | "symlink" | "copy" | "from-git" | "left"
  detail: string | null
  /** Left because it can only be a symlink, and they can't be made here. */
  needsSymlinks?: boolean
}

/**
 * Puts each of a project's skill links right, as a clone or another tool can leave them: missing,
 * broken, a junction where a symlink can be made now, a committed copy of the skill (the same files)
 * instead of a link, or a symlink git checked out as a small file (core.symlinks off). On Windows
 * with symlinks, git is set to check symlinks out as symlinks in this repository.
 */
export function repairProjectLinks(ref: ScopeRef): {
  kind: LinkKind
  changes: LinkRepair[]
  gitSymlinks: "on" | "turned on" | null
} {
  const kind = linkKind()
  const changes: LinkRepair[] = []
  let gitSymlinks: "on" | "turned on" | null = null
  const root = ref.root!
  if (process.platform === "win32" && kind === "symlink") {
    const cur = gitIn(root, ["config", "--get", "core.symlinks"])
    if (cur.out === "true") gitSymlinks = "on"
    else if (gitIn(root, ["config", "core.symlinks", "true"]).ok) gitSymlinks = "turned on"
  }
  const dir = skillsDirOf(ref)
  const claude = linkTargets("project", root, []).find((t) => t.agent === "claude")
  if (!claude || !existsSync(dir)) return { kind, changes, gitSymlinks }
  for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  )) {
    const sdir = path.join(dir, e.name)
    if (isPartialCopy(e.name) || !existsSync(path.join(sdir, "SKILL.md"))) continue
    const link = path.join(claude.dir, e.name)
    const rel = path.relative(root, link).split(path.sep).join("/")
    const st = lstatOrNull(link)
    const before = st?.isSymbolicLink()
      ? linkState(link, sdir)
        ? isShareableLink(link)
          ? "shareable"
          : "junction"
        : "broken"
      : st?.isDirectory()
        ? "folder"
        : st
          ? "file"
          : "none"
    if (before === "folder") {
      if (!existsSync(path.join(link, "SKILL.md")) || skillHash(link) !== skillHash(sdir)) {
        changes.push({
          name: e.name,
          what: "left",
          detail: `${rel} is a folder that differs from .agents/skills/${e.name}; arco left it alone`,
        })
        continue
      }
      rmSync(link, { recursive: true, force: true })
    } else if (before === "file") {
      let text = ""
      try {
        text = readFileSync(link, "utf8").trim()
      } catch {}
      if (!text || !samePath(path.resolve(path.dirname(link), text), sdir)) {
        changes.push({ name: e.name, what: "left", detail: `${rel} is a file of its own; arco left it alone` })
        continue
      }
      if (kind === "junction") {
        changes.push({
          name: e.name,
          what: "left",
          detail: `${rel} came from git as a symlink, which needs Windows Developer Mode here (arco's sessions still give Claude the skill)`,
          needsSymlinks: true,
        })
        continue
      }
      // Git checks the link out again, now as one, when the file is as git left it.
      if (
        gitIn(root, ["diff", "--quiet", "--", rel]).ok &&
        gitIn(root, ["checkout", "--", rel]).ok &&
        isShareableLink(link)
      ) {
        changes.push({ name: e.name, what: "from-git", detail: null })
        continue
      }
      rmSync(link, { force: true })
    }
    const linked = linkSkill(ref, e.name).find((l) => l.agent === "claude")
    const what: LinkRepair["what"] =
      before === "folder" ? "copy" : before === "file" ? "from-git" : before === "junction" ? "symlink" : "linked"
    if (!linked?.ok) changes.push({ name: e.name, what: "left", detail: `couldn't link ${rel}` })
    else if (before !== "shareable" && !(before === "junction" && kind === "junction"))
      changes.push({ name: e.name, what, detail: null })
  }
  return { kind, changes, gitSymlinks }
}

/** Installs one skill folder under `name` and records where it came from. */
export async function installSkill(
  ref: ScopeRef,
  skill: SkillMeta,
  from: {
    source: string
    sourceType: string
    sourceUrl: string
    ref: string | null
    commit: string | null
    treeId: string | null
  },
): Promise<InstalledSkill> {
  const dir = skillsDirOf(ref)
  const dest = path.join(dir, skill.name)
  mkdirSync(dir, { recursive: true })
  await copySkill(skill.dir, dest)
  const common = {
    source: from.source,
    sourceType: from.sourceType,
    ...(from.ref ? { ref: from.ref } : {}),
    ...(from.commit ? { commit: from.commit } : {}),
    ...(from.sourceType !== "local" ? { skillPath: skill.path } : {}),
  }
  if (ref.scope === "global") {
    await updateLock<GlobalLockEntry, void>(globalLockPath(), 3, (lock) => {
      const now = new Date().toISOString()
      lock.skills[skill.name] = {
        ...common,
        sourceUrl: from.sourceUrl,
        skillFolderHash: from.treeId ?? "",
        installedAt: lock.skills[skill.name]?.installedAt ?? now,
        updatedAt: now,
      }
    })
  } else {
    // A github source is its owner/repo; the URL is kept only for other git hosts.
    const sourceUrl = from.sourceType === "git" ? { sourceUrl: from.sourceUrl } : {}
    const source = from.sourceType === "local" ? portableLocal(from.source, ref.root!) : from.source
    await updateLock<ProjectLockEntry, void>(projectLockPath(ref.root!), 2, (lock) => {
      lock.skills[skill.name] = { ...common, source, ...sourceUrl, computedHash: skillHash(dest) }
    })
  }
  linkSkill(ref, skill.name)
  return listSkills(ref).find((s) => s.name === skill.name)!
}

/** A local source as the project lock keeps it: relative to the project, `/`-separated. */
function portableLocal(source: string, root: string): string {
  const rel = path.relative(root, path.resolve(source))
  if (path.isAbsolute(rel)) return path.resolve(source).split(path.sep).join("/")
  const p = rel.split(path.sep).join("/")
  return !p ? "." : p === ".." || p.startsWith("../") ? p : `./${p}`
}

/** Removes a skill: its folder, its links and its lock entry. */
export async function removeSkill(ref: ScopeRef, name: string): Promise<{ removed: boolean; links: number }> {
  const dir = skillsDirOf(ref)
  const sdir = path.join(dir, path.basename(name))
  let links = 0
  for (const t of linkTargets(ref.scope, ref.root, ref.claudeProfiles)) {
    const link = path.join(t.dir, name)
    if (removeLink(link, sdir)) links++
    if (ref.scope === "project" && process.platform === "win32" && !lstatOrNull(link))
      keepOutOfGit(ref.root!, path.relative(ref.root!, link), false)
  }
  const st = lstatOrNull(sdir)
  if (st?.isSymbolicLink()) unlinkSync(sdir)
  else if (st) rmSync(sdir, { recursive: true, force: true })
  const file = ref.scope === "global" ? globalLockPath() : projectLockPath(ref.root!)
  let inLock = false
  if (existsSync(file)) {
    inLock = await updateLock<unknown, boolean>(file, ref.scope === "global" ? 3 : 2, (lock) => {
      if (!Object.hasOwn(lock.skills, name)) return false
      delete lock.skills[name]
      return true
    })
  }
  return { removed: Boolean(st) || inLock, links }
}

/**
 * Links each of the machine's skills into a Claude profile folder (an arco account's) that lacks it:
 * one added since by another tool, or a profile made since.
 */
export function linkGlobalSkillsInto(profileDir: string): number {
  const dir = globalSkillsDir()
  if (!existsSync(dir)) return 0
  let made = 0
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const sdir = path.join(dir, e.name)
    if (isPartialCopy(e.name) || !existsSync(path.join(sdir, "SKILL.md"))) continue
    const link = path.join(profileDir, "skills", e.name)
    if (lstatOrNull(link)) continue
    if (makeLink(sdir, link).ok) made++
  }
  return made
}

/** Copies a skills folder's own skills (not links to shared ones) into a new profile. */
export function copyOwnSkills(from: string, to: string) {
  if (!existsSync(from)) return
  for (const e of readdirSync(from, { withFileTypes: true })) {
    if (!e.isDirectory() || e.isSymbolicLink()) continue
    copySkillTree(path.join(from, e.name), path.join(to, e.name))
  }
}

function copySkillTree(src: string, dest: string) {
  mkdirSync(dest, { recursive: true })
  for (const e of readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name)
    if (e.isDirectory()) copySkillTree(s, path.join(dest, e.name))
    else if (e.isFile()) copyFileSync(s, path.join(dest, e.name))
  }
}

export function lockEntries(ref: ScopeRef): Record<string, GlobalLockEntry | ProjectLockEntry> {
  return lockOf(ref).skills
}
