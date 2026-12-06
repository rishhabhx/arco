/** The links agents read skills through: symlinks where they work, junctions on Windows without them, kept out of git when they can't be shared. */
import path from "node:path"
import os from "node:os"
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import type { LinkKind } from "./skill-model.ts"

// ---------------------------------------------------------------- links

export function lstatOrNull(p: string) {
  try {
    return lstatSync(p)
  } catch {
    return null
  }
}

export function samePath(a: string, b: string) {
  const n = (p: string) => (process.platform === "linux" ? path.resolve(p) : path.resolve(p).toLowerCase())
  return n(a) === n(b)
}

/** Where a link points, resolved; null when `p` isn't a link. */
export function linkTarget(p: string): string | null {
  const st = lstatOrNull(p)
  if (!st?.isSymbolicLink()) return null
  try {
    return path.resolve(path.dirname(p), readlinkSync(p))
  } catch {
    return null
  }
}

export let symlinksWork = false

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
export function isShareableLink(p: string): boolean {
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

export function gitIn(root: string, args: string[]): { ok: boolean; out: string } {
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

export const EXCLUDE_BEGIN = "# arco: skill links git can't keep on this machine (junctions; see arco skills links)"

export const EXCLUDE_END = "# arco: end"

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

export function linkState(link: string, target: string): boolean {
  const to = linkTarget(link)
  if (to === null) return false
  try {
    return samePath(realpathSync(link), realpathSync(target))
  } catch {
    return false
  }
}
