/**
 * projects: folders the user works in, saved under a name. a project is one git repository or a
 * parent folder holding several (a product with its backend, frontend and admin repos, each with
 * its own history). its repositories are found by looking through the folder, and a session
 * belongs to the project its repository (or, outside git, its folder) is in.
 */
import { existsSync, readdirSync, readFileSync, statSync, type Dirent } from "node:fs"
import path from "node:path"
import type { ProjectRepo, SessionInfo } from "../types.ts"

// folders that hold dependencies or build output, never a project's own repositories.
const SKIP = new Set([
  "node_modules",
  "vendor",
  "target",
  "dist",
  "build",
  "out",
  "__pycache__",
  "bower_components",
  "Pods",
  "DerivedData",
])

// paths compare case-insensitively on Windows and macOS default volumes.
const norm = (p: string) => {
  const r = path.resolve(p).replace(/[\\/]+$/, "")
  return process.platform === "linux" ? r : r.toLowerCase()
}

/** whether `p` is `root` or inside it. */
export function isInside(root: string, p: string | null | undefined): boolean {
  if (!p) return false
  const a = norm(root)
  const b = norm(p)
  return b === a || b.startsWith(a + path.sep)
}

/** whether two paths name the same folder. */
export const samePath = (a: string, b: string) => norm(a) === norm(b)

/** the folder a session works for: its main repository, or its folder when it isn't in one. */
export const sessionHome = (s: SessionInfo) => s.repoPath ?? s.worktreePath

/** the checked-out branch of the repository at `dir`, read from HEAD (no git process). */
export function headBranch(dir: string): string | null {
  try {
    let gitDir = path.join(dir, ".git")
    if (statSync(gitDir).isFile()) {
      // a worktree or submodule: .git is a file pointing at the real git directory.
      const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(gitDir, "utf8"))
      if (!m) return null
      gitDir = path.resolve(dir, m[1]!.trim())
    }
    const head = readFileSync(path.join(gitDir, "HEAD"), "utf8").trim()
    return head.startsWith("ref: refs/heads/") ? head.slice("ref: refs/heads/".length) : null
  } catch {
    return null
  }
}

/**
 * the git repositories in a project folder: the folder itself when it is one, and those below it,
 * nested ones included, down to `maxDepth` levels. hidden folders, dependency and build folders
 * and arco's own worktree folders are skipped, and at most `maxDirs` folders are read, so a large
 * folder stays quick.
 */
export function findRepos(root: string, maxDepth = 3, maxDirs = 3000): ProjectRepo[] {
  const repos: ProjectRepo[] = []
  let read = 0
  const walk = (dir: string, depth: number) => {
    if (existsSync(path.join(dir, ".git")))
      repos.push({ path: dir, rel: path.relative(root, dir) || ".", branch: headBranch(dir) })
    if (depth >= maxDepth || read++ >= maxDirs) return
    let entries: Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith(".") || SKIP.has(e.name) || e.name.endsWith(".arco")) continue
      walk(path.join(dir, e.name), depth + 1)
    }
  }
  walk(path.resolve(root), 0)
  return repos.sort((a, b) =>
    a.rel === "." ? -1 : b.rel === "." ? 1 : a.rel.localeCompare(b.rel, undefined, { sensitivity: "base" }),
  )
}

/** the top folder of the git repository `dir` is in, or null when it isn't in one. */
export function repoRootOf(dir: string): string | null {
  let d = path.resolve(dir)
  for (;;) {
    if (existsSync(path.join(d, ".git"))) return d
    const up = path.dirname(d)
    if (up === d) return null
    d = up
  }
}

/** one level of a folder, for choosing a project folder. */
export interface FolderList {
  /** the folder listed; "" lists the drives (Windows). */
  path: string
  /** one level up; "" for the drives, null at the top. */
  parent: string | null
  folders: { name: string; path: string; repo: boolean }[]
}

/** the visible folders in `dir` (hidden and system ones left out), each marked if it is a repo. */
export function listFolders(dir: string): FolderList {
  if (dir === "") {
    const drives = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"].map((l) => `${l}:\\`).filter((d) => existsSync(d))
    return { path: "", parent: null, folders: drives.map((d) => ({ name: d, path: d, repo: false })) }
  }
  const p = path.resolve(dir)
  const up = path.dirname(p)
  const parent = up !== p ? up : process.platform === "win32" ? "" : null
  let entries: Dirent[] = []
  try {
    entries = readdirSync(p, { withFileTypes: true })
  } catch {}
  const folders = entries
    .filter(
      (e) =>
        e.isDirectory() && !e.name.startsWith(".") && !e.name.startsWith("$") && e.name !== "System Volume Information",
    )
    .map((e) => ({ name: e.name, path: path.join(p, e.name), repo: existsSync(path.join(p, e.name, ".git")) }))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }))
  return { path: p, parent, folders }
}

/** `base`, or `base-2`, `base-3`… when that name is taken (names compare without case). */
export function uniqueName(base: string, taken: string[]): string {
  const used = new Set(taken.map((t) => t.toLowerCase()))
  if (!used.has(base.toLowerCase())) return base
  let n = 2
  while (used.has(`${base}-${n}`.toLowerCase())) n++
  return `${base}-${n}`
}
