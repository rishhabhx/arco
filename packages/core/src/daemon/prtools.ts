/**
 * a session's pull request, for its agent to act on (agents/mcp/prs.ts): how it stands, the logs of the checks that
 * failed, running those again, bringing the base branch in, and merging. all through `gh`, in the session's own
 * worktree.
 *
 * merging is guarded: the agent must have looked at the pull request (pr.status) first, and arco merges only the head
 * it saw. if anything was pushed since, the merge is refused before `gh` is asked, and `gh` is given the same head
 * (--match-head-commit), so a push in between fails there too.
 */
import type { Daemon } from "../daemon.ts"
import type { Runtime } from "./shared.ts"
import { ArcoError } from "../protocol.ts"
import { formatStatus, readStatus, STATUS_FIELDS, type PrStatus } from "../coordination/prstatus.ts"
import { gh, NO_GITHUB_REMOTE, prTargets, type PrTarget } from "./prs.ts"

export type { PrStatus } from "../coordination/prstatus.ts"

/** the session's branch whose pull request is meant: its own, or, in a task across repositories, the one named. */
function targetOf(rt: Runtime, repo: string | null | undefined): PrTarget {
  const all = prTargets(rt.info)
  if (!all.length)
    throw new ArcoError("no_branch", `${rt.info.id} has no branch of its own to have a pull request (no worktree).`)
  if (repo) {
    const t = all.find((x) => x.repo === repo)
    if (!t)
      throw new ArcoError("not_found", `${rt.info.id} has no repository ${repo}: ${all.map((x) => x.repo).join(", ")}.`)
    return t
  }
  if (all.length > 1)
    throw new ArcoError(
      "missing_argument",
      `${rt.info.id} works across ${all.length} repositories (${all.map((x) => x.repo).join(", ")}): say which with repo.`,
    )
  return all[0]!
}

function needGh() {
  if (!Bun.which("gh"))
    throw new ArcoError("gh_missing", "GitHub's gh isn't installed, and arco reads pull requests through it.")
}

/** what `gh` said when it failed: its last words. */
function ghFailure(r: { err: string; out: string }): string {
  return (r.err.trim() || r.out.trim()).split("\n").slice(-3).join(" ").trim() || "no output"
}

async function view(t: PrTarget): Promise<PrStatus> {
  const r = await gh(t.worktreePath, ["pr", "view", t.branch, "--json", STATUS_FIELDS])
  if (r.code !== 0) {
    if (/no pull requests found/i.test(r.err))
      throw new ArcoError("no_pr", `There's no pull request for ${t.branch} yet.`, "arco pr <id>")
    if (NO_GITHUB_REMOTE.test(r.err))
      throw new ArcoError("no_github_remote", "This repository has no GitHub remote, so it has no pull requests.")
    throw new ArcoError("gh_failed", `gh pr view failed: ${ghFailure(r)}`)
  }
  return readStatus(t.repo, JSON.parse(r.out))
}

/** the heads the agent has seen, by repository: what a merge may take. */
function seenHeads(rt: Runtime): Record<string, string> {
  const v = rt.info.meta.prSeenHead
  return v && typeof v === "object" ? (v as Record<string, string>) : {}
}

/** a look at the pull request: how it stands, and its head noted as the one a merge may take. */
export async function prStatus(d: Daemon, p: { id: string; repo?: string | null }): Promise<PrStatus> {
  needGh()
  const rt = d.rt(String(p.id ?? ""))
  const t = targetOf(rt, p.repo)
  const s = await view(t)
  d.setMeta(rt, { prSeenHead: { ...seenHeads(rt), [t.repo]: s.head } })
  return s
}

/** the most of a failed job's log the agent is given: its end, where the failure is. */
const LOG_LINES = 200
const LOG_CHARS = 30_000

/** the logs of the failed checks: each failed job's failed steps (GitHub Actions); other checks, their links. */
export async function prLogs(
  d: Daemon,
  p: { id: string; repo?: string | null; check?: string | null },
): Promise<{ status: PrStatus; logs: { check: string; url: string | null; log: string | null; note?: string }[] }> {
  const status = await prStatus(d, p)
  const t = targetOf(d.rt(p.id), p.repo)
  let failed = status.checks.filter((c) => c.state === "failed")
  if (p.check) {
    const want = p.check.toLowerCase()
    failed = status.checks.filter((c) => c.name.toLowerCase().includes(want))
    if (!failed.length) throw new ArcoError("not_found", `No check named like ${p.check} on #${status.number}.`)
  }
  const logs: { check: string; url: string | null; log: string | null; note?: string }[] = []
  let room = LOG_CHARS
  for (const c of failed) {
    if (!c.runId) {
      logs.push({ check: c.name, url: c.url, log: null, note: "not a GitHub Actions check: its log is at its link" })
      continue
    }
    const args = ["run", "view", c.runId, "--log-failed", ...(c.jobId ? ["--job", c.jobId] : [])]
    const r = await gh(t.worktreePath, args)
    if (r.code !== 0) {
      logs.push({ check: c.name, url: c.url, log: null, note: `gh run view failed: ${ghFailure(r)}` })
      continue
    }
    const lines = r.out.split(/\r?\n/).filter((l) => l.trim())
    let text = lines.slice(-LOG_LINES).join("\n")
    if (lines.length > LOG_LINES) text = `… ${lines.length - LOG_LINES} earlier lines\n${text}`
    if (text.length > room) text = `… cut to fit\n${text.slice(text.length - Math.max(room, 0))}`
    room -= text.length
    logs.push({ check: c.name, url: c.url, log: text || "(the run has no failed steps' log yet)" })
    if (room <= 0) break
  }
  return { status, logs }
}

/** run the failed GitHub Actions jobs again: each run with a failed check, once. */
export async function prRerun(
  d: Daemon,
  p: { id: string; repo?: string | null },
): Promise<{ status: PrStatus; runs: string[]; skipped: string[] }> {
  const status = await prStatus(d, p)
  const t = targetOf(d.rt(p.id), p.repo)
  const failed = status.checks.filter((c) => c.state === "failed")
  const runs = [...new Set(failed.flatMap((c) => (c.runId ? [c.runId] : [])))]
  const skipped = failed.filter((c) => !c.runId).map((c) => c.name)
  if (!failed.length) throw new ArcoError("nothing_failed", `No check failed on #${status.number}.`)
  if (!runs.length)
    throw new ArcoError(
      "not_actions",
      `The failed checks on #${status.number} (${skipped.join(", ")}) aren't GitHub Actions runs; arco can't run them again.`,
    )
  for (const run of runs) {
    const r = await gh(t.worktreePath, ["run", "rerun", run, "--failed"])
    if (r.code !== 0) throw new ArcoError("gh_failed", `gh run rerun ${run} failed: ${ghFailure(r)}`)
  }
  return { status, runs, skipped }
}

/** bring the base branch into the pull request's branch on GitHub: a merge commit, or with rebase a rebase. */
export async function prUpdate(
  d: Daemon,
  p: { id: string; repo?: string | null; rebase?: boolean },
): Promise<{ status: PrStatus; how: "merge" | "rebase" }> {
  const before = await prStatus(d, p)
  if (before.state !== "OPEN") throw new ArcoError("not_open", `#${before.number} is ${before.state.toLowerCase()}.`)
  const t = targetOf(d.rt(p.id), p.repo)
  const r = await gh(t.worktreePath, ["pr", "update-branch", String(before.number), ...(p.rebase ? ["--rebase"] : [])])
  if (r.code !== 0) throw new ArcoError("gh_failed", `gh pr update-branch failed: ${ghFailure(r)}`)
  return { status: await prStatus(d, p), how: p.rebase ? "rebase" : "merge" }
}

export type MergeMethod = "merge" | "squash" | "rebase"

/** the way the repository merges: the one asked for, else squash, merge or rebase, whichever it allows first. */
async function mergeMethod(t: PrTarget, want: string | null | undefined): Promise<MergeMethod> {
  if (want === "merge" || want === "squash" || want === "rebase") return want
  if (want) throw new ArcoError("invalid_arguments", `Merge how? squash, merge or rebase, not ${want}.`)
  const r = await gh(t.worktreePath, [
    "repo",
    "view",
    "--json",
    "squashMergeAllowed,mergeCommitAllowed,rebaseMergeAllowed",
  ])
  if (r.code === 0) {
    const v = JSON.parse(r.out)
    if (v.squashMergeAllowed) return "squash"
    if (v.mergeCommitAllowed) return "merge"
    if (v.rebaseMergeAllowed) return "rebase"
  }
  return "squash"
}

/**
 * merge the pull request on GitHub, only at the head the agent last looked at (pr.status). auto: let GitHub merge it
 * once its required checks pass.
 */
export async function prMerge(
  d: Daemon,
  p: { id: string; repo?: string | null; method?: string | null; auto?: boolean },
): Promise<{ status: PrStatus; method: MergeMethod; auto: boolean }> {
  needGh()
  const rt = d.rt(String(p.id ?? ""))
  const t = targetOf(rt, p.repo)
  const seen = seenHeads(rt)[t.repo]
  if (!seen)
    throw new ArcoError(
      "not_looked",
      "Look at the pull request first (pr_status): arco merges only the head you've seen, its checks and review included.",
    )
  const now = await view(t)
  if (now.state !== "OPEN") throw new ArcoError("not_open", `#${now.number} is ${now.state.toLowerCase()}.`)
  if (now.head !== seen) {
    d.setMeta(rt, { prSeenHead: { ...seenHeads(rt), [t.repo]: now.head } })
    throw new ArcoError(
      "head_moved",
      `#${now.number} changed since you looked: its head is ${now.head.slice(0, 12)}, not ${seen.slice(0, 12)}. Nothing was merged; here it is now:\n${formatStatus(now)}`,
    )
  }
  const method = await mergeMethod(t, p.method)
  const r = await gh(t.worktreePath, [
    "pr",
    "merge",
    String(now.number),
    `--${method}`,
    "--match-head-commit",
    seen,
    ...(p.auto ? ["--auto"] : []),
  ])
  if (r.code !== 0) throw new ArcoError("gh_failed", `gh pr merge failed: ${ghFailure(r)}`)
  d.store.addEvent(rt.info.id, "pr-merge", { number: now.number, head: seen, method, auto: Boolean(p.auto) })
  return { status: await view(t).catch(() => now), method, auto: Boolean(p.auto) }
}
