/**
 * a pull request as its agent reads it (agents/mcp/prs.ts, daemon/prtools.ts): how it stands, and each check with
 * the GitHub Actions run and job behind it.
 */
import { checkState, type CheckState } from "./prwatch.ts"

/** the JSON fields a look at the pull request asks `gh pr view` for. */
export const STATUS_FIELDS =
  "number,url,title,state,isDraft,mergeable,mergeStateStatus,headRefOid,headRefName,baseRefName,reviewDecision,autoMergeRequest,statusCheckRollup"

/** a check, with the GitHub Actions run and job behind it when there is one. */
export interface PrCheck {
  name: string
  state: CheckState
  url: string | null
  runId: string | null
  jobId: string | null
}

export interface PrStatus {
  repo: string
  number: number
  url: string
  title: string
  state: string
  draft: boolean
  mergeable: string
  mergeState: string | null
  head: string
  branch: string
  base: string
  review: string | null
  autoMerge: boolean
  checks: PrCheck[]
}

/** a check from `gh pr view`'s statusCheckRollup, with its Actions run and job read from its link. */
export function prCheck(c: any): PrCheck {
  const url = typeof c.detailsUrl === "string" ? c.detailsUrl : typeof c.targetUrl === "string" ? c.targetUrl : null
  const m = url ? /\/actions\/runs\/(\d+)(?:\/job\/(\d+))?/.exec(url) : null
  return {
    name: String(c.name ?? c.context ?? "check"),
    state: checkState(c),
    url,
    runId: m?.[1] ?? null,
    jobId: m?.[2] ?? null,
  }
}

export function readStatus(repo: string, v: any): PrStatus {
  return {
    repo,
    number: Number(v.number),
    url: String(v.url ?? ""),
    title: String(v.title ?? ""),
    state: String(v.state ?? "OPEN"),
    draft: Boolean(v.isDraft),
    mergeable: String(v.mergeable ?? "UNKNOWN"),
    mergeState: typeof v.mergeStateStatus === "string" ? v.mergeStateStatus : null,
    head: String(v.headRefOid ?? ""),
    branch: String(v.headRefName ?? ""),
    base: String(v.baseRefName ?? ""),
    review: typeof v.reviewDecision === "string" && v.reviewDecision ? v.reviewDecision : null,
    autoMerge: Boolean(v.autoMergeRequest),
    checks: (Array.isArray(v.statusCheckRollup) ? v.statusCheckRollup : []).map(prCheck),
  }
}

/** a pull request's state, for the agent to read. */
export function formatStatus(s: PrStatus): string {
  const count = (st: CheckState) => s.checks.filter((c) => c.state === st).length
  const lines = [
    `${s.repo ? `${s.repo}: ` : ""}#${s.number} "${s.title}" (${s.state.toLowerCase()}${s.draft ? ", draft" : ""}) ${s.url}`,
    `${s.branch} @ ${s.head.slice(0, 12)} into ${s.base} · mergeable: ${s.mergeable.toLowerCase()}${s.mergeState ? ` (${s.mergeState.toLowerCase()})` : ""} · review: ${s.review?.toLowerCase().replace(/_/g, " ") ?? "none required"} · auto-merge: ${s.autoMerge ? "on" : "off"}`,
    s.checks.length
      ? `checks: ${count("passed")} passed, ${count("failed")} failed, ${count("pending")} pending`
      : "checks: none reported",
  ]
  for (const c of s.checks.filter((x) => x.state !== "passed"))
    lines.push(`  ${c.state === "failed" ? "✗" : "…"} ${c.name}${c.url ? ` ${c.url}` : ""}`)
  return lines.join("\n")
}
