/**
 * landing a session's work: merge into its base, bring the base in, or open a pull request.
 *
 *  - the result commit is built with `git merge-tree --write-tree` + `commit-tree`, so nothing is
 *    checked out to compute it and a predicted conflict leaves every branch and file untouched.
 *  - the target branch is then advanced with `update-ref` when no checkout has it, or with
 *    `git merge --ff-only <result>` in the checkout that does: git refuses rather than overwrite the
 *    user's local changes, and their unrelated edits stay where they are.
 *  - bringing the base in happens in the agent's own worktree, where conflict markers are left for
 *    the agent to resolve.
 */
import { ArcoError } from "../protocol.ts"
import { git, headCommit, resolveRef } from "./git.ts"

export type MergeStrategy = "merge" | "squash" | "ff"
export const MERGE_STRATEGIES: MergeStrategy[] = ["merge", "squash", "ff"]

export type MergeResult =
  | { status: "merged"; commit: string; target: string; fastForward: boolean; checkout: string | null }
  | { status: "up_to_date"; target: string }
  | { status: "conflict"; target: string; files: string[] }

export type SyncResult = { status: "up_to_date" | "merged"; commit: string } | { status: "conflict"; files: string[] }

/** author/committer for commits arco makes, when the repository has no identity configured. */
async function identityEnv(cwd: string): Promise<Record<string, string>> {
  const name = await git(["config", "user.name"], { cwd, allowFail: true })
  const email = await git(["config", "user.email"], { cwd, allowFail: true })
  const env: Record<string, string> = {}
  if (name.code !== 0 || !name.stdout.trim())
    Object.assign(env, { GIT_AUTHOR_NAME: "arco", GIT_COMMITTER_NAME: "arco" })
  if (email.code !== 0 || !email.stdout.trim())
    Object.assign(env, { GIT_AUTHOR_EMAIL: "arco@localhost", GIT_COMMITTER_EMAIL: "arco@localhost" })
  return env
}

/** is there anything (tracked changes or untracked files, minus ignored) not yet committed? */
export async function hasPending(worktree: string): Promise<boolean> {
  return (await git(["status", "--porcelain", "--untracked-files=all"], { cwd: worktree })).stdout.trim() !== ""
}

/**
 * commit everything not yet committed in an arco worktree (agents often leave their work
 * uncommitted). runs the repository's commit hooks; a failing hook fails the merge.
 */
export async function commitPending(worktree: string, message: string): Promise<{ committed: boolean; head: string }> {
  if (await hasPending(worktree)) {
    await git(["add", "-A"], { cwd: worktree })
    await git(["commit", "-q", "-m", message], { cwd: worktree, env: await identityEnv(worktree) })
    return { committed: true, head: (await headCommit(worktree))! }
  }
  const head = await headCommit(worktree)
  if (!head) throw new ArcoError("no_commits", "This worktree has no commits.")
  return { committed: false, head }
}

async function isAncestor(cwd: string, a: string, b: string) {
  return (await git(["merge-base", "--is-ancestor", a, b], { cwd, allowFail: true })).code === 0
}

/** the checkout that has `branch` checked out, if any (main checkout or a linked worktree). */
export async function checkoutOf(repoRoot: string, branch: string): Promise<string | null> {
  const list = (await git(["worktree", "list", "--porcelain"], { cwd: repoRoot })).stdout
  let current: string | null = null
  for (const line of list.split("\n")) {
    if (line.startsWith("worktree ")) current = line.slice(9).trim()
    else if (line.trim() === `branch refs/heads/${branch}`) return current
  }
  return null
}

/** `main` from "main", "refs/heads/main"; null for remote-tracking refs and raw commits. */
export async function localBranch(repoRoot: string, ref: string | null): Promise<string | null> {
  if (!ref) return null
  const name = ref.replace(/^refs\/heads\//, "")
  const r = await git(["rev-parse", "--verify", "--quiet", `refs/heads/${name}`], { cwd: repoRoot, allowFail: true })
  return r.code === 0 ? name : null
}

/**
 * merge `source` (a commit) into local branch `target`. conflicts are found before anything moves;
 * on conflict nothing changes and the conflicting files are returned.
 */
export async function mergeInto(opts: {
  repoRoot: string
  source: string
  target: string
  strategy: MergeStrategy
  message: string
}): Promise<MergeResult> {
  const { repoRoot, source, target, strategy, message } = opts
  const targetSha = await resolveRef(repoRoot, `refs/heads/${target}`)
  if (!targetSha) throw new ArcoError("no_target", `There is no local branch ${target} to merge into.`)
  const sourceSha = await resolveRef(repoRoot, source)
  if (!sourceSha) throw new ArcoError("git_failed", `Cannot resolve ${source}.`)
  if (await isAncestor(repoRoot, sourceSha, targetSha)) return { status: "up_to_date", target }

  const canFastForward = await isAncestor(repoRoot, targetSha, sourceSha)
  let result: string
  if (strategy === "ff" || (strategy === "merge" && canFastForward)) {
    if (!canFastForward) {
      throw new ArcoError(
        "not_fast_forward",
        `${target} has moved on since this work started, so it can't be fast-forwarded.`,
      )
    }
    result = sourceSha
  } else {
    const mt = await git(["merge-tree", "--write-tree", "--name-only", "--no-messages", targetSha, sourceSha], {
      cwd: repoRoot,
      allowFail: true,
    })
    if (mt.code === 1) {
      const files = [
        ...new Set(
          mt.stdout
            .split("\n")
            .map((l) => l.trim())
            .filter(Boolean)
            .slice(1),
        ),
      ]
      return { status: "conflict", target, files }
    }
    if (mt.code !== 0) throw new ArcoError("git_failed", `git merge-tree failed: ${mt.stderr.trim()}`)
    const tree = mt.stdout.split("\n")[0]!.trim()
    const parents = strategy === "squash" ? ["-p", targetSha] : ["-p", targetSha, "-p", sourceSha]
    result = (
      await git(["commit-tree", tree, ...parents, "-m", message], { cwd: repoRoot, env: await identityEnv(repoRoot) })
    ).stdout.trim()
  }

  const checkout = await checkoutOf(repoRoot, target)
  if (checkout) {
    const r = await git(["merge", "--ff-only", "--quiet", result], { cwd: checkout, allowFail: true })
    if (r.code !== 0) {
      throw new ArcoError(
        "target_dirty",
        `${target} is checked out in ${checkout} and git refused to update it: ${(r.stderr || r.stdout).trim().split("\n").slice(0, 4).join(" ")}`,
        `git -C "${checkout}" status`,
      )
    }
  } else {
    await git(["update-ref", "-m", `arco: merge into ${target}`, `refs/heads/${target}`, result, targetSha], {
      cwd: repoRoot,
    })
  }
  return { status: "merged", commit: result, target, fastForward: result === sourceSha, checkout }
}

/**
 * bring `baseRef` into the worktree's branch (a normal merge, in that worktree). on conflict the
 * merge is left in progress with markers in the files, for the agent to resolve and commit.
 */
export async function syncFromBase(worktree: string, baseRef: string, message: string): Promise<SyncResult> {
  const base = await resolveRef(worktree, baseRef)
  if (!base) throw new ArcoError("no_target", `Cannot resolve ${baseRef}.`)
  const head = await headCommit(worktree)
  if (head && (await isAncestor(worktree, base, head))) return { status: "up_to_date", commit: head }
  const r = await git(["merge", "--no-ff", "-m", message, base], {
    cwd: worktree,
    allowFail: true,
    env: await identityEnv(worktree),
  })
  if (r.code === 0) return { status: "merged", commit: (await headCommit(worktree))! }
  const unmerged = (await git(["diff", "--name-only", "--diff-filter=U"], { cwd: worktree, allowFail: true })).stdout
  const files = unmerged
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
  if (!files.length) throw new ArcoError("git_failed", `git merge failed: ${(r.stderr || r.stdout).trim()}`)
  return { status: "conflict", files }
}

/** is a merge in progress in this worktree (conflicts not yet committed)? */
export async function mergeInProgress(worktree: string): Promise<boolean> {
  return (await git(["rev-parse", "--verify", "--quiet", "MERGE_HEAD"], { cwd: worktree, allowFail: true })).code === 0
}

export function conflictPrompt(baseRef: string, files: string[]) {
  return [
    `${baseRef} changed while you worked, and merging it into your branch conflicts in:`,
    ...files.map((f) => `  - ${f}`),
    `A merge is in progress. Resolve every conflict marker so both sides' intent is kept, run the relevant`,
    `tests, then stage the files and run \`git commit --no-edit\` to finish the merge. Say what you decided.`,
  ].join("\n")
}

export interface PrResult {
  remote: string
  branch: string
  base: string
  pushed: boolean
  url: string | null
  /** how the pull request was (or should be) opened. */
  via: "gh" | "manual" | "dry-run"
  commands: string[][]
}

/** push the branch and open a pull request with `gh` when it's available and the remote is on GitHub. */
export async function openPullRequest(opts: {
  worktree: string
  branch: string
  base: string
  title: string
  body: string
  draft?: boolean
  dryRun?: boolean
}): Promise<PrResult> {
  const { worktree, branch, base } = opts
  const remotes = (await git(["remote"], { cwd: worktree })).stdout
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
  const configured = (await git(["config", `branch.${base}.remote`], { cwd: worktree, allowFail: true })).stdout.trim()
  const remote = remotes.includes(configured) ? configured : remotes.includes("origin") ? "origin" : remotes[0]
  if (!remote)
    throw new ArcoError("no_remote", "This repository has no remote to push to.", "git remote add origin <url>")
  const url = (await git(["remote", "get-url", remote], { cwd: worktree })).stdout.trim()
  const push = ["git", "push", "-u", remote, `${branch}:${branch}`]
  const gh = Bun.which("gh")
  const ghCmd = [
    "gh",
    "pr",
    "create",
    "--head",
    branch,
    "--base",
    base.replace(new RegExp(`^${remote}/`), ""),
    "--title",
    opts.title,
    "--body",
    opts.body,
  ]
  if (opts.draft) ghCmd.push("--draft")
  const useGh = Boolean(gh) && /github\.com[:/]/i.test(url)
  const commands = useGh ? [push, ghCmd] : [push]
  if (opts.dryRun) return { remote, branch, base, pushed: false, url: null, via: "dry-run", commands }

  const p = await git(push.slice(1), { cwd: worktree, allowFail: true })
  if (p.code !== 0)
    throw new ArcoError(
      "push_failed",
      `git push failed: ${(p.stderr || p.stdout).trim().split("\n").slice(-3).join(" ")}`,
    )
  if (!useGh) return { remote, branch, base, pushed: true, url: null, via: "manual", commands }

  const proc = Bun.spawn([gh!, ...ghCmd.slice(1)], {
    cwd: worktree,
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
    windowsHide: true,
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  if (code !== 0)
    throw new ArcoError(
      "pr_failed",
      `The branch was pushed, but gh pr create failed: ${stderr.trim().split("\n").slice(-2).join(" ")}`,
    )
  const link = stdout.match(/https?:\/\/\S+/)?.[0] ?? null
  return { remote, branch, base, pushed: true, url: link, via: "gh", commands }
}

/**
 * can a new branch called `name` be created? Git refuses invalid names, and names nested under an
 * existing branch ("a/b" when "a" exists) or above one ("a" when "a/b" exists).
 */
export async function checkNewBranch(repoRoot: string, name: string): Promise<void> {
  const ok = await git(["check-ref-format", "--branch", name], { cwd: repoRoot, allowFail: true })
  if (ok.code !== 0) throw new ArcoError("invalid_arguments", `"${name}" is not a valid branch name.`)
  const parts = name.split("/")
  for (let i = 1; i < parts.length; i++) {
    const parent = parts.slice(0, i).join("/")
    if (await resolveRef(repoRoot, `refs/heads/${parent}`)) {
      throw new ArcoError(
        "invalid_arguments",
        `Git can't create ${name} because a branch named ${parent} exists; pick another name.`,
      )
    }
  }
  const below = await git(["for-each-ref", "--count=1", "--format=%(refname:short)", `refs/heads/${name}/`], {
    cwd: repoRoot,
    allowFail: true,
  })
  if (below.stdout.trim())
    throw new ArcoError(
      "invalid_arguments",
      `Git can't create ${name} because ${below.stdout.trim()} exists; pick another name.`,
    )
}

/** create a local branch at `at` (it must not exist yet). */
export async function createBranch(repoRoot: string, name: string, at: string): Promise<void> {
  await checkNewBranch(repoRoot, name)
  const r = await git(["update-ref", "-m", "arco: integration branch", `refs/heads/${name}`, at, ""], {
    cwd: repoRoot,
    allowFail: true,
  })
  if (r.code !== 0) throw new ArcoError("git_failed", `Couldn't create ${name}: ${r.stderr.trim()}`)
}

export interface StackPlan {
  /** ids in an order where each one merges cleanly on top of the ones before it. */
  order: string[]
  /** ids that conflict with the stack, with the conflicting files. */
  conflicts: { id: string; files: string[] }[]
}

/**
 * find an order in which the given commits merge cleanly on top of `tip`, keeping the given order
 * where possible: one that conflicts is retried after the rest, since a later one may not touch the
 * same lines. only object-database writes happen (trees and unreferenced commits); no ref, index or
 * file changes.
 */
export async function planStack(
  repoRoot: string,
  tip: string,
  items: { id: string; commit: string }[],
): Promise<StackPlan> {
  const env = await identityEnv(repoRoot)
  const order: string[] = []
  let pending = [...items]
  let progress = true
  while (pending.length && progress) {
    progress = false
    for (const it of [...pending]) {
      if (!(await isAncestor(repoRoot, it.commit, tip))) {
        if (await isAncestor(repoRoot, tip, it.commit)) tip = it.commit
        else {
          const mt = await git(["merge-tree", "--write-tree", "--no-messages", tip, it.commit], {
            cwd: repoRoot,
            allowFail: true,
          })
          if (mt.code === 1) continue
          if (mt.code !== 0) throw new ArcoError("git_failed", `git merge-tree failed: ${mt.stderr.trim()}`)
          const tree = mt.stdout.split("\n")[0]!.trim()
          tip = (
            await git(["commit-tree", tree, "-p", tip, "-p", it.commit, "-m", "arco: planned merge"], {
              cwd: repoRoot,
              env,
            })
          ).stdout.trim()
        }
      }
      order.push(it.id)
      pending = pending.filter((x) => x !== it)
      progress = true
    }
  }
  const conflicts: StackPlan["conflicts"] = []
  for (const it of pending) {
    const mt = await git(["merge-tree", "--write-tree", "--name-only", "--no-messages", tip, it.commit], {
      cwd: repoRoot,
      allowFail: true,
    })
    conflicts.push({
      id: it.id,
      files: [
        ...new Set(
          mt.stdout
            .split("\n")
            .map((l) => l.trim())
            .filter(Boolean)
            .slice(1),
        ),
      ],
    })
  }
  return { order, conflicts }
}
