/**
 * tasks across several repositories. a folder that isn't a repository itself can hold several (a product's frontend,
 * backend and admin, each with its own history), and one piece of work often changes more than one of them. such a
 * task gets a folder of its own inside it, .arco/tasks/<name>, with a worktree of each repository it needs, all on
 * one branch, laid out as they are in the folder: its agent works across them as it would in the folder itself, and
 * the folder's instructions and documents are still around it. each repository's changes stay its own: committed,
 * merged and sent as pull requests one repository at a time.
 *
 * a session's repositories are its parts: one for a session in a repository, one per repository for a task like this.
 */
import path from "node:path"
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs"
import { ArcoError } from "../protocol.ts"
import * as G from "../git/git.ts"
import { envFiles } from "../git/env.ts"
import { loadRepoConfig } from "../platform/config.ts"
import { removeRetrying } from "../platform/fsretry.ts"
import { findRepos, isInside } from "./projects.ts"
import type { ProjectRepo, SessionInfo } from "../types.ts"

export interface RepoPart {
  /** its folder in the task's folder, as in the folder it came from (law, services/api); "" for a session in one repository. */
  name: string
  repoPath: string
  worktreePath: string
  branch: string | null
  baseRef: string | null
  /** where its branch started: what it made is what came after. */
  startCommit: string | null
  /** what was copied in from the main checkout (env files). */
  copied: string[]
}

export interface Workspace {
  /** the folder that holds the repositories. */
  root: string
  repos: RepoPart[]
}

type PartOf = Pick<SessionInfo, "repoPath" | "worktreePath" | "branch" | "baseRef" | "meta">

/** the repositories a task across several works in, or null for any other session. */
export function workspaceOf(info: Pick<SessionInfo, "meta">): Workspace | null {
  const w = info.meta.workspace as Workspace | undefined
  return w && typeof w.root === "string" && Array.isArray(w.repos) && w.repos.length ? w : null
}

/** a session's repositories: its own, or each of a task's across several. */
export function repoParts(info: PartOf): RepoPart[] {
  const w = workspaceOf(info)
  if (w) return w.repos
  if (!info.repoPath) return []
  return [
    {
      name: "",
      repoPath: info.repoPath,
      worktreePath: info.worktreePath,
      branch: info.branch,
      baseRef: info.baseRef,
      startCommit: typeof info.meta.startCommit === "string" ? info.meta.startCommit : null,
      copied: Array.isArray(info.meta.copied) ? (info.meta.copied as string[]) : [],
    },
  ]
}

/** a path in a part, as the session's changes name it: prefixed with the part's folder in a task across several. */
export const partPath = (part: RepoPart, file: string) => (part.name ? `${part.name}/${file}` : file)

/** the part a path of the session's (partPath) is in, and the path inside it. */
export function partOfPath(parts: RepoPart[], file: string): { part: RepoPart; file: string } | null {
  const f = file.replaceAll("\\", "/")
  for (const part of [...parts].sort((a, b) => b.name.length - a.name.length)) {
    if (!part.name) return { part, file: f }
    if (f.startsWith(`${part.name}/`)) return { part, file: f.slice(part.name.length + 1) }
  }
  return null
}

/** the repositories in a folder that isn't one, each once (not those inside another), by their folder. */
export function workspaceRepos(root: string): ProjectRepo[] {
  const all = findRepos(root).filter((r) => r.rel !== ".")
  return all
    .filter((r) => !all.some((o) => o !== r && isInside(o.path, r.path)))
    .map((r) => ({ ...r, rel: r.rel.replaceAll("\\", "/") }))
}

/**
 * the repositories a task in `root` works across: those named (their folders, or "all"), else the ones its arco.toml
 * names ([workspace] repos). null: none named and none set, so the session runs in the folder itself.
 */
export function chooseRepos(root: string, named: string[] | null | undefined): ProjectRepo[] | null {
  const found = workspaceRepos(root)
  const want = named?.length ? named : loadRepoConfig(root).workspace.repos
  if (!want?.length || !found.length) return null
  if (want.length === 1 && want[0] === "all") return found
  const list = found.map((r) => r.rel).join(", ")
  const out: ProjectRepo[] = []
  for (const n of want) {
    const key = n.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase()
    const r = found.find((x) => x.rel.toLowerCase() === key || path.basename(x.path).toLowerCase() === key)
    if (!r) throw new ArcoError("not_found", `No repository ${n} in ${root}. Its repositories: ${list}.`)
    if (!out.includes(r)) out.push(r)
  }
  return out
}

/** the folder a task's folders go in. */
export const tasksFolder = (root: string) => path.join(root, ".arco", "tasks")

/**
 * makes a task's folder in `root`: a worktree of each repository on one new branch (its name free in all of them),
 * from `baseRef` or each repository's own base, with its env files copied in. nothing is made unless every repository
 * has that base; if one fails, the ones made are taken away again.
 */
export async function createTaskFolder(o: {
  root: string
  repos: ProjectRepo[]
  slug: string
  sessionId: string
  baseRef?: string | null
}): Promise<{ path: string; branch: string; repos: RepoPart[]; copied: string[] }> {
  const plan: { repo: ProjectRepo; baseRef: string; copy: string[] }[] = []
  for (const repo of o.repos) {
    if (!(await G.headCommit(repo.path)))
      throw new ArcoError("no_commits", `${repo.rel} has no commits yet, so there is nothing to branch from.`)
    const cfg = loadRepoConfig(repo.path)
    const baseRef =
      o.baseRef || cfg.worktree.base || (await G.currentBranch(repo.path)) || (await G.headCommit(repo.path))!
    if (!(await G.resolveRef(repo.path, baseRef)))
      throw new ArcoError(
        "invalid_arguments",
        `${repo.rel} has no ${baseRef} to start from: name a base every one of these repositories has (--base), or set [worktree] base in ${repo.rel}'s arco.toml.`,
      )
    plan.push({ repo, baseRef, copy: [...cfg.worktree.copy, ...(cfg.worktree.env ? await envFiles(repo.path) : [])] })
  }
  let branch = `arco/${o.slug}`
  for (const { repo } of plan)
    if (await G.resolveRef(repo.path, `refs/heads/${branch}`)) {
      branch = `arco/${o.slug}-${o.sessionId}`
      break
    }
  const base = tasksFolder(o.root)
  let dir = path.join(base, o.slug)
  if (existsSync(dir)) dir = path.join(base, `${o.slug}-${o.sessionId}`)
  mkdirSync(dir, { recursive: true })
  const made: RepoPart[] = []
  try {
    for (const { repo, baseRef, copy } of plan) {
      const wt = path.join(dir, repo.rel)
      await G.git(["worktree", "add", "-b", branch, wt, baseRef], { cwd: repo.path })
      const startCommit = (await G.git(["rev-parse", "HEAD"], { cwd: wt, allowFail: true })).stdout.trim() || null
      made.push({
        name: repo.rel,
        repoPath: repo.path,
        worktreePath: wt,
        branch,
        baseRef,
        startCommit,
        copied: G.copyIntoWorktree(repo.path, wt, copy),
      })
    }
  } catch (e) {
    await removeTaskFolder({ root: o.root, repos: made }, dir, { deleteBranch: true })
    throw e
  }
  // the folder's own env files (and what its arco.toml copies), for what runs from the task's folder.
  const own = loadRepoConfig(o.root).worktree
  const rootEnv = readdirSync(o.root, { withFileTypes: true })
    .filter((e) => e.isFile() && /^\.env(\..+)?$/.test(e.name))
    .map((e) => e.name)
  const copied = G.copyIntoWorktree(o.root, dir, [...own.copy, ...(own.env ? rootEnv : [])])
  writeInstructions(o.root, dir, branch, made)
  return { path: dir, branch, repos: made, copied }
}

/**
 * a folder for reviewing a task across several repositories, laid out as the task's own: a detached worktree of each
 * at its snapshot (what the task had, committed or not), so the reviewer reads, builds and tests it without touching
 * the author's files. each part's baseRef is where the task's branch left its base, so its diff is what's reviewed.
 */
export async function createReviewFolder(o: {
  root: string
  slug: string
  sessionId: string
  parts: { part: RepoPart; snapshot: string; base: string }[]
}): Promise<{ path: string; repos: RepoPart[] }> {
  const base = tasksFolder(o.root)
  let dir = path.join(base, o.slug)
  if (existsSync(dir)) dir = path.join(base, `${o.slug}-${o.sessionId}`)
  mkdirSync(dir, { recursive: true })
  const made: RepoPart[] = []
  try {
    for (const x of o.parts) {
      const wt = path.join(dir, x.part.name)
      await G.git(["worktree", "add", "--detach", wt, x.snapshot], { cwd: x.part.repoPath })
      made.push({
        name: x.part.name,
        repoPath: x.part.repoPath,
        worktreePath: wt,
        branch: null,
        baseRef: x.base,
        startCommit: x.snapshot,
        copied: [],
      })
    }
  } catch (e) {
    await removeTaskFolder({ root: o.root, repos: made }, dir, { deleteBranch: false })
    throw e
  }
  const name = path.basename(o.root)
  writeFileSync(
    path.join(dir, "AGENTS.md"),
    [
      `# A review of a task across ${name}'s repositories`,
      "",
      `This folder is a snapshot of one task's work across ${name} (${o.root}), for review: a git worktree of each`,
      "repository the task works in, checked out at what it had, committed or not.",
      "",
      ...made.map((p) => `- \`${p.name}/\`: ${p.name}; its changes are \`git -C ${p.name} diff ${p.baseRef} HEAD\``),
      "",
      `Read, build and test here as you need; don't change the files. ${name}'s own folders of these repositories (in`,
      `${o.root}) are their main checkouts, shared with other work: never change them.`,
      "",
    ].join("\n"),
  )
  writeFileSync(path.join(dir, "CLAUDE.md"), "@AGENTS.md\n")
  return { path: dir, repos: made }
}

/** takes a task's worktrees away (their branches too, when asked), then its folder. */
export async function removeTaskFolder(w: Workspace, dir: string, opts: { deleteBranch: boolean }) {
  for (const part of w.repos)
    await G.removeWorktree(part.repoPath, part.worktreePath, { deleteBranch: opts.deleteBranch ? part.branch : null })
  if (isInside(tasksFolder(w.root), dir)) await removeRetrying(dir)
}

/**
 * what the agent reads first in a task's folder (AGENTS.md, and CLAUDE.md pointing to it; the folder isn't a
 * repository, so neither ends up in one): which folders are its own, and that the folder's main checkouts aren't.
 */
function writeInstructions(root: string, dir: string, branch: string, parts: RepoPart[]) {
  const name = path.basename(root)
  const own = ["AGENTS.md", "CLAUDE.md"].filter((f) => existsSync(path.join(root, f)))
  const text = [
    `# A task across ${name}'s repositories`,
    "",
    `This folder is one task's own copy of ${name} (${root}): a git worktree of each repository the task needs, all`,
    `on branch \`${branch}\`.`,
    "",
    ...parts.map((p) => `- \`${p.name}/\`: ${p.name}, from \`${p.baseRef}\``),
    "",
    "Make the task's changes here, in these folders. Each one is its own repository with its own history: commit in",
    "each one that changed, on its own.",
    `${name}'s own folders of these repositories (in ${root}) are their main checkouts, shared with other work: read`,
    "them if you need to, never change them.",
    own.length
      ? `${name}'s instructions are in ${own.map((f) => path.join(root, f)).join(" and ")}; its notes and documents are there to read too.`
      : `${name}'s notes and documents (in ${root}) are there to read.`,
    "",
  ].join("\n")
  writeFileSync(path.join(dir, "AGENTS.md"), text)
  writeFileSync(path.join(dir, "CLAUDE.md"), "@AGENTS.md\n")
}
