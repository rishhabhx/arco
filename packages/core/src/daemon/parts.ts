/**
 * a session's changes in each of its repositories (its one, or each of a task's across several: coordination/
 * workspace.ts), and what's done with them repository by repository: diffs, turns, merges, syncs and pull requests.
 * paths are the session's own: in a task across several, prefixed with the repository's folder (law/src/x.ts).
 */
import { existsSync } from "node:fs"
import { ArcoError } from "../protocol.ts"
import * as G from "../git/git.ts"
import * as M from "../git/merge.ts"
import { listTurns, turnChanges, type Turn } from "../records/turns.ts"
import { partOfPath, partPath, repoParts, type RepoPart } from "../coordination/workspace.ts"
import type { ChangedFile, SessionInfo } from "../types.ts"

export const snapshotRef = (id: string) => `refs/arco/snapshots/${id}`

const named = (part: RepoPart, files: ChangedFile[]) => files.map((f) => ({ ...f, path: partPath(part, f.path) }))

/** a session in no repository has no changes to show. */
export function partsOf(info: SessionInfo): RepoPart[] {
  const parts = repoParts(info)
  if (!parts.length) throw new ArcoError("not_a_repo", "This session is not in a git repository.")
  return parts
}

export interface PartChanges {
  part: RepoPart
  /** where its branch left its base; null: nothing to compare with. */
  base: string | null
  /** its files now, as a commit (a snapshot: nothing in its worktree changes to take one). */
  snapshot: string
  files: ChangedFile[]
  /** files another program held, as git last had them. */
  held: string[]
}

/** what the session changed in each repository: from where its branch left its base to its files now. */
export async function partChanges(info: SessionInfo): Promise<PartChanges[]> {
  const out: PartChanges[] = []
  for (const part of partsOf(info)) {
    if (!existsSync(part.worktreePath)) continue
    const snap = await G.snapshot(part.worktreePath, snapshotRef(info.id))
    const base = (part.baseRef && (await G.mergeBase(part.worktreePath, part.baseRef, snap.commit))) ?? snap.head
    const files = base ? await G.changedFiles(part.worktreePath, base, snap.commit) : []
    out.push({
      part,
      base,
      snapshot: snap.commit,
      files: named(part, files),
      held: (snap.held ?? []).map((f) => partPath(part, f)),
    })
  }
  return out
}

/** the patch of a diff in each repository (or of one file, named as the session names it). */
export async function partsPatch(
  diffs: { part: RepoPart; from: string | null; to: string }[],
  file?: string,
): Promise<{ patch: string; truncated: boolean }> {
  let patch = ""
  let truncated = false
  for (const x of diffs) {
    if (!x.from) continue
    let only: string | undefined
    if (file) {
      const hit = partOfPath([x.part], file)
      if (!hit) continue
      only = hit.file
    }
    const r = await G.diffPatch(x.part.repoPath, x.from, x.to, only, x.part.name || undefined)
    patch += r.patch
    truncated ||= r.truncated
  }
  return { patch, truncated }
}

/** each repository's checkpoints; they're taken in all of them at once, so turn n is the same moment in each. */
export async function partTurns(info: SessionInfo): Promise<{ part: RepoPart; turns: Turn[] }[]> {
  return Promise.all(partsOf(info).map(async (part) => ({ part, turns: await listTurns(part.repoPath, info.id) })))
}

/** what turn n changed in each repository; null where there's no turn before it to compare with. */
export async function turnPartChanges(lists: { part: RepoPart; turns: Turn[] }[], n: number) {
  const out: { part: RepoPart; from: string; to: string; files: ChangedFile[] }[] = []
  for (const { part, turns } of lists) {
    const ch = await turnChanges(part.repoPath, turns, n)
    if (ch) out.push({ part, from: ch.from, to: ch.to, files: named(part, ch.files) })
  }
  return out
}

/** where each repository's work goes: the branch named, else the one it started from (a local branch either way). */
async function targets(i: SessionInfo, into: string | undefined, command: string) {
  const out: { part: RepoPart; target: string }[] = []
  for (const part of partsOf(i)) {
    if (await M.mergeInProgress(part.worktreePath))
      throw new ArcoError(
        "merge_in_progress",
        `${i.id} is still resolving a merge in ${part.name}.`,
        `arco attach ${i.id}`,
      )
    const target = await M.localBranch(part.repoPath, into ?? part.baseRef)
    if (!target)
      throw new ArcoError(
        "invalid_arguments",
        `Which local branch should ${part.name} go into?`,
        `${command} --into main`,
      )
    out.push({ part, target })
  }
  return out
}

const label = (targets: string[]) => [...new Set(targets)].join(", ")

/**
 * merges a task's work in each repository into its target. pending work is committed first, and every merge is
 * checked before any is made: all of them go in, or (a conflict anywhere) none.
 */
export async function mergeParts(i: SessionInfo, p: { into?: string; strategy: M.MergeStrategy; message?: string }) {
  const plan = await targets(i, p.into, `arco merge ${i.id}`)
  const heads: { committed: boolean; head: string }[] = []
  const conflicts: string[] = []
  for (const { part, target } of plan) {
    const pending = await M.commitPending(part.worktreePath, i.title)
    heads.push(pending)
    const tip = (await G.resolveRef(part.repoPath, `refs/heads/${target}`))!
    if (p.strategy === "ff") {
      const ff = await G.git(["merge-base", "--is-ancestor", tip, pending.head], {
        cwd: part.repoPath,
        allowFail: true,
      })
      if (ff.code !== 0)
        throw new ArcoError(
          "not_fast_forward",
          `${target} in ${part.name} has moved on since this work started, so it can't be fast-forwarded; nothing was merged.`,
        )
    } else {
      const m = await G.predictMerge(part.repoPath, pending.head, tip)
      if (!m.clean) conflicts.push(...m.files.map((f) => partPath(part, f)))
    }
  }
  const target = label(plan.map((x) => x.target))
  const committedPending = heads.some((h) => h.committed)
  if (conflicts.length) return { status: "conflict" as const, target, files: conflicts, repos: [], committedPending }
  const repos: ({ repo: string } & M.MergeResult)[] = []
  for (const [n, { part, target: into }] of plan.entries()) {
    const message = p.message ?? (p.strategy === "squash" ? i.title : `Merge ${i.branch}: ${i.title}`)
    const r = await M.mergeInto({
      repoRoot: part.repoPath,
      source: heads[n]!.head,
      target: into,
      strategy: p.strategy,
      message,
    })
    repos.push({ repo: part.name, ...r })
  }
  const merged = repos.filter((r) => r.status === "merged")
  return {
    status: merged.length ? ("merged" as const) : ("up_to_date" as const),
    target,
    commit: merged[0]?.status === "merged" ? merged[0].commit : null,
    fastForward: merged.every((r) => r.status === "merged" && r.fastForward),
    repos,
    committedPending,
  }
}

/** brings each repository's base (or `from`) into its branch; conflicts stay for the agent to resolve. */
export async function syncParts(i: SessionInfo, from: string | undefined) {
  const repos: ({ repo: string } & M.SyncResult)[] = []
  for (const part of partsOf(i)) {
    const base = from ?? part.baseRef
    if (!base) continue
    await M.commitPending(part.worktreePath, `${i.title} (work in progress)`)
    repos.push({
      repo: part.name,
      ...(await M.syncFromBase(part.worktreePath, base, `Merge ${base} into ${part.branch ?? "HEAD"}`)),
    })
  }
  const files = repos.flatMap((r) =>
    r.status === "conflict" ? r.files.map((f) => partPath(partsOf(i).find((x) => x.name === r.repo)!, f)) : [],
  )
  if (files.length) return { status: "conflict" as const, files, repos }
  const merged = repos.find((r) => r.status === "merged")
  return {
    status: merged ? ("merged" as const) : ("up_to_date" as const),
    commit:
      merged && merged.status !== "conflict" ? merged.commit : (repos[0] as { commit?: string } | undefined)?.commit,
    repos,
  }
}

/** a pull request in each repository the task made commits in, into its base (or `base`). */
export async function prParts(
  i: SessionInfo,
  p: { base?: string; title?: string; body?: string; draft?: boolean; dryRun?: boolean },
) {
  const parts = partsOf(i)
  const repos: ({ repo: string } & (M.PrResult | { skipped: string }))[] = []
  const names = parts.map((x) => x.name).join(", ")
  for (const part of parts) {
    if (!part.branch) continue
    const base = p.base ?? (await M.localBranch(part.repoPath, part.baseRef)) ?? part.baseRef
    if (!base)
      throw new ArcoError(
        "invalid_arguments",
        `Which branch should ${part.name}'s pull request target?`,
        `arco pr ${i.id} --base main`,
      )
    // what's pending is committed first, so (trying it out) it counts as made.
    const pending = p.dryRun
      ? await M.hasPending(part.worktreePath)
      : (await M.commitPending(part.worktreePath, i.title)).committed
    const ahead = await G.git(["rev-list", "--count", `${base}..HEAD`], { cwd: part.worktreePath, allowFail: true })
    if (!pending && ahead.code === 0 && Number(ahead.stdout.trim()) === 0) {
      repos.push({ repo: part.name, skipped: `no commits on ${part.branch} that ${base} doesn't have` })
      continue
    }
    const body = p.body ?? i.prompt ?? i.title
    repos.push({
      repo: part.name,
      ...(await M.openPullRequest({
        worktree: part.worktreePath,
        branch: part.branch,
        base,
        title: p.title ?? i.title,
        body: parts.length > 1 ? `${body}\n\nOne change across ${names}: a pull request in each that changed.` : body,
        draft: p.draft,
        dryRun: p.dryRun,
      })),
    })
  }
  return { repos }
}
