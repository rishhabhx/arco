/**
 * Git and worktree manager.
 *
 *  - snapshots use a throwaway GIT_INDEX_FILE, so committed, staged,
 *    unstaged and untracked changes become one tree without touching the user's index or worktree.
 *    we seed it from the real index so git only re-hashes files that changed.
 *  - snapshot commits live under refs/arco/snapshots/<session>, hidden from `git branch`.
 *  - conflict prediction runs `git merge-tree --write-tree` on two snapshots: an exact answer
 *    from git's own merge, with no checkout and no side effects.
 *  - report unknown rather than guess: failures surface as errors, never as "no changes".
 */
import path from "node:path"
import os from "node:os"
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  rmSync,
  cpSync,
  readFileSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { ArcoError } from "../protocol.ts"
import { removeRetrying } from "../platform/fsretry.ts"
import type { ChangedFile } from "../types.ts"

export interface GitResult {
  code: number
  stdout: string
  stderr: string
}

export async function git(
  args: string[],
  opts: { cwd: string; env?: Record<string, string>; allowFail?: boolean },
): Promise<GitResult> {
  const proc = Bun.spawn(["git", ...args], {
    cwd: opts.cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...opts.env },
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
    // the daemon has no console; without this every git call would open a console window on Windows.
    windowsHide: true,
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  if (code !== 0 && !opts.allowFail) {
    throw new ArcoError(
      "git_failed",
      `git ${args.slice(0, 3).join(" ")} failed: ${stderr.trim() || stdout.trim() || `exit ${code}`}`,
    )
  }
  return { code, stdout, stderr }
}

async function out(args: string[], cwd: string, env?: Record<string, string>) {
  return (await git(args, { cwd, env })).stdout.trim()
}

/** top level of the worktree containing `cwd`, or null if it is not in a git repo. */
export async function worktreeRoot(cwd: string): Promise<string | null> {
  const r = await git(["rev-parse", "--show-toplevel"], { cwd, allowFail: true })
  return r.code === 0 ? path.resolve(r.stdout.trim()) : null
}

/** the main repository root (the checkout that owns .git), even when `cwd` is a linked worktree. */
export async function mainRepoRoot(cwd: string): Promise<string | null> {
  const r = await git(["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, allowFail: true })
  if (r.code !== 0) return null
  const common = path.resolve(r.stdout.trim())
  return path.basename(common) === ".git" ? path.dirname(common) : common
}

export async function currentBranch(cwd: string): Promise<string | null> {
  const r = await git(["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd, allowFail: true })
  return r.code === 0 ? r.stdout.trim() : null
}

export async function headCommit(cwd: string): Promise<string | null> {
  const r = await git(["rev-parse", "--verify", "--quiet", "HEAD"], { cwd, allowFail: true })
  return r.code === 0 ? r.stdout.trim() : null
}

export function slugify(text: string, max = 40): string {
  const s = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, max)
    .replace(/-+$/g, "")
  return s || "task"
}

/**
 * where worktrees go: a sibling of the repo, `<repo>.arco/<slug>`. outside the main checkout so
 * watchers, tsc and test runners in the main tree never see them, and short enough for Windows paths.
 */
export function worktreeBase(repoRoot: string, location = "beside"): string {
  if (process.env.ARCO_WORKTREES) return path.join(process.env.ARCO_WORKTREES, path.basename(repoRoot))
  if (location === "inside") return path.join(repoRoot, ".arco", "worktrees")
  if (location !== "beside") {
    const dir = location.startsWith("~") ? path.join(os.homedir(), location.slice(1)) : path.resolve(repoRoot, location)
    return path.join(dir, path.basename(repoRoot))
  }
  return path.join(path.dirname(repoRoot), `${path.basename(repoRoot)}.arco`)
}

/**
 * keep .arco/ folders out of the repository's status (worktrees placed inside it, files arco leaves in a worktree for
 * an agent), in .git/info/exclude: never committed, and no tracked file touched.
 */
export async function excludeInside(repoRoot: string) {
  const common = path.resolve(repoRoot, await out(["rev-parse", "--git-common-dir"], repoRoot))
  const file = path.join(common, "info", "exclude")
  mkdirSync(path.dirname(file), { recursive: true })
  const cur = existsSync(file) ? readFileSync(file, "utf8") : ""
  if (cur.split(/\r?\n/).includes("/.arco/")) return
  writeFileSync(file, cur + (cur && !cur.endsWith("\n") ? "\n" : "") + "/.arco/\n")
}

export async function createWorktree(opts: {
  repoRoot: string
  slug: string
  sessionId: string
  baseRef?: string
  detachAt?: string
  location?: string
}): Promise<{ path: string; branch: string | null; baseRef: string }> {
  const { repoRoot } = opts
  if (!(await headCommit(repoRoot))) {
    throw new ArcoError(
      "no_commits",
      "This repository has no commits yet, so there is nothing to branch from.",
      'git commit --allow-empty -m "init"',
    )
  }
  const base = worktreeBase(repoRoot, opts.location)
  if (opts.location === "inside" && !process.env.ARCO_WORKTREES) await excludeInside(repoRoot)
  mkdirSync(base, { recursive: true })
  let dir = path.join(base, opts.slug)
  if (existsSync(dir)) dir = path.join(base, `${opts.slug}-${opts.sessionId}`)

  const baseRef = opts.baseRef || (await currentBranch(repoRoot)) || (await out(["rev-parse", "HEAD"], repoRoot))
  if (opts.detachAt) {
    await git(["worktree", "add", "--detach", dir, opts.detachAt], { cwd: repoRoot })
    return { path: dir, branch: null, baseRef }
  }
  let branch = `arco/${opts.slug}`
  const exists = await git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], {
    cwd: repoRoot,
    allowFail: true,
  })
  if (exists.code === 0) branch = `arco/${opts.slug}-${opts.sessionId}`
  await git(["worktree", "add", "-b", branch, dir, baseRef], { cwd: repoRoot })
  return { path: dir, branch, baseRef }
}

export async function removeWorktree(repoRoot: string, dir: string, opts: { deleteBranch?: string | null } = {}) {
  await git(["worktree", "remove", "--force", dir], { cwd: repoRoot, allowFail: true })
  // on Windows an agent that just stopped, or git, can hold it a moment longer.
  if (existsSync(dir)) await removeRetrying(dir)
  await git(["worktree", "prune"], { cwd: repoRoot, allowFail: true })
  if (opts.deleteBranch) await git(["branch", "-D", opts.deleteBranch], { cwd: repoRoot, allowFail: true })
}

/** copy untracked-but-needed files (.env and friends) from the main checkout into a new worktree. */
export function copyIntoWorktree(repoRoot: string, worktree: string, entries: string[]) {
  const copied: string[] = []
  for (const entry of new Set(entries.map((e) => e.replaceAll("\\", "/")))) {
    const src = path.join(repoRoot, entry)
    if (!existsSync(src)) continue
    const dest = path.join(worktree, entry)
    // a nested one (apps/web/.env) goes into a folder that may not be checked out.
    mkdirSync(path.dirname(dest), { recursive: true })
    cpSync(src, dest, { recursive: true, errorOnExist: false })
    copied.push(entry)
  }
  return copied
}

export interface Snapshot {
  commit: string
  tree: string
  head: string | null
  /** files another program held so they couldn't be read: in the snapshot as git last had them. */
  held?: string[]
}

/** git couldn't read these files: another program has them open (an editor or formatter writing, an antivirus). */
function heldFiles(stderr: string): string[] {
  return [...stderr.matchAll(/unable to index file '([^']+)'/g)].map((m) => m[1]!)
}

/**
 * capture everything in a worktree (committed + staged + unstaged + untracked, minus ignored) as a
 * hidden commit, without touching the real index or files.
 */
export async function snapshot(worktree: string, refName?: string): Promise<Snapshot> {
  const realIndex = path.resolve(worktree, await out(["rev-parse", "--git-path", "index"], worktree))
  const tmpIndex = path.join(os.tmpdir(), `arco-index-${process.pid}-${Math.random().toString(36).slice(2)}`)
  try {
    if (existsSync(realIndex)) {
      copyFileSync(realIndex, tmpIndex)
      // Git re-reads a file whose timestamp isn't older than the index's own ("racily clean"), so a
      // same-size edit within the second of its last check isn't missed. a fresh timestamp on the
      // copy would switch that off; keep the original's (ms precision rounds down: only safer).
      const st = statSync(realIndex)
      utimesSync(tmpIndex, st.atime, st.mtime)
    }
    const env = { GIT_INDEX_FILE: tmpIndex }
    const head = await headCommit(worktree)
    if (!existsSync(realIndex) && head) await git(["read-tree", head], { cwd: worktree, env })
    // a file another program holds for a moment is tried again; one still held keeps the version git had of it, and
    // the rest of the changes are snapshotted all the same.
    let held: string[] = []
    for (let attempt = 0; ; attempt++) {
      const r = await git(["add", "-A", "--ignore-errors", "--", "."], { cwd: worktree, env, allowFail: true })
      held = r.code === 0 ? [] : heldFiles(r.stderr)
      if (r.code !== 0 && !held.length)
        throw new ArcoError("git_failed", `git add -A failed: ${r.stderr.trim() || `exit ${r.code}`}`)
      if (!held.length || attempt >= 2) break
      await Bun.sleep(150 * (attempt + 1))
    }
    const tree = await out(["write-tree"], worktree, env)
    const commitArgs = ["commit-tree", tree, "-m", "arco snapshot"]
    if (head) commitArgs.push("-p", head)
    const commit = await out(commitArgs, worktree, {
      GIT_AUTHOR_NAME: "arco",
      GIT_AUTHOR_EMAIL: "arco@localhost",
      GIT_COMMITTER_NAME: "arco",
      GIT_COMMITTER_EMAIL: "arco@localhost",
    })
    if (refName) await git(["update-ref", refName, commit], { cwd: worktree })
    return { commit, tree, head, ...(held.length ? { held } : {}) }
  } finally {
    rmSync(tmpIndex, { force: true })
  }
}

export async function mergeBase(cwd: string, a: string, b: string): Promise<string | null> {
  const r = await git(["merge-base", a, b], { cwd, allowFail: true })
  return r.code === 0 ? r.stdout.trim() : null
}

export async function changedFiles(cwd: string, from: string, to: string): Promise<ChangedFile[]> {
  const [numstat, nameStatus] = await Promise.all([
    out(["diff", "--numstat", "-M", from, to], cwd),
    out(["diff", "--name-status", "-M", from, to], cwd),
  ])
  const stats = new Map<string, { a: number | null; d: number | null }>()
  for (const line of numstat.split("\n").filter(Boolean)) {
    const [a, d, ...rest] = line.split("\t")
    const file = rest
      .join("\t")
      .replace(/^.*=> /, "")
      .replace(/[{}]/g, "")
    stats.set(file, { a: a === "-" ? null : Number(a), d: d === "-" ? null : Number(d) })
  }
  return nameStatus
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const parts = line.split("\t")
      const status = parts[0]!
      const file = parts[parts.length - 1]!
      const s = stats.get(file)
      return { path: file, status: status[0]!, additions: s?.a ?? null, deletions: s?.d ?? null }
    })
}

const MAX_PATCH = 512 * 1024

/** prefix: a folder the paths are shown under (a repository's, in a task across several). */
export async function diffPatch(
  cwd: string,
  from: string,
  to: string,
  file?: string,
  prefix?: string,
): Promise<{ patch: string; truncated: boolean }> {
  const args = ["diff", "-M", "--no-color"]
  if (prefix) args.push(`--src-prefix=a/${prefix}/`, `--dst-prefix=b/${prefix}/`)
  args.push(from, to)
  if (file) args.push("--", file)
  const patch = await out(args, cwd)
  return patch.length > MAX_PATCH ? { patch: patch.slice(0, MAX_PATCH), truncated: true } : { patch, truncated: false }
}

/** would merging these two commits conflict? exact, via git's merge machinery, with no checkout. */
export async function predictMerge(cwd: string, a: string, b: string): Promise<{ clean: boolean; files: string[] }> {
  const r = await git(["merge-tree", "--write-tree", "--name-only", "--no-messages", a, b], { cwd, allowFail: true })
  if (r.code === 0) return { clean: true, files: [] }
  if (r.code === 1) {
    const lines = r.stdout
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
    return { clean: false, files: [...new Set(lines.slice(1))] }
  }
  throw new ArcoError("git_failed", `git merge-tree failed: ${r.stderr.trim()}`)
}

export async function resolveRef(cwd: string, ref: string): Promise<string | null> {
  const r = await git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { cwd, allowFail: true })
  return r.code === 0 ? r.stdout.trim() : null
}

/**
 * the ref a checkout arco did not create should be compared with: the repository's default branch
 * when working on another branch, otherwise the branch's upstream; null means "uncommitted only".
 */
export async function inferBaseRef(cwd: string, branch: string | null): Promise<string | null> {
  const originHead = await git(["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], {
    cwd,
    allowFail: true,
  })
  let def: string | null = originHead.code === 0 ? originHead.stdout.trim() : null
  if (!def) {
    for (const b of ["main", "master", "trunk", "develop"]) {
      if ((await git(["rev-parse", "--verify", "--quiet", `refs/heads/${b}`], { cwd, allowFail: true })).code === 0) {
        def = b
        break
      }
    }
  }
  const defName = def?.replace(/^origin\//, "") ?? null
  if (def && branch && branch !== defName) return def
  const up = await git(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"], { cwd, allowFail: true })
  return up.code === 0 ? up.stdout.trim() : null
}
