/**
 * watching a session's pull request: what `gh` says about it, what changed since the last look,
 * and what to tell the agent and the user. the first look only records; news is what changes after.
 */

/** a PR as one look saw it. */
export interface PrSnapshot {
  number: number
  url: string
  state: "OPEN" | "MERGED" | "CLOSED"
  draft: boolean
  /** MERGEABLE, CONFLICTING or UNKNOWN (GitHub is still working it out). */
  mergeable: string
  head: string
  /** each check by name: "pending", "passed" or "failed". */
  checks: Record<string, CheckState>
  /** reviews and comments by others, by id, seen so far. */
  seen: string[]
}

export type CheckState = "pending" | "passed" | "failed"

export interface Feedback {
  id: string
  author: string
  kind: "review" | "comment" | "line"
  /** for a review: APPROVED, CHANGES_REQUESTED or COMMENTED. */
  state?: string
  body: string
  /** for a line comment: where. */
  where?: string
  url?: string
}

export type PrNews =
  | { type: "checks_failed"; names: string[] }
  | { type: "checks_passed" }
  | { type: "conflict" }
  | { type: "feedback"; items: Feedback[] }
  | { type: "merged" }
  | { type: "closed" }

const FAILED = new Set(["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"])
const PASSED = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"])

/** the JSON fields `gh pr view` is asked for. */
export const PR_FIELDS = "number,url,state,isDraft,mergeable,headRefOid,statusCheckRollup,reviews,comments"

/** a check from `gh pr view`'s statusCheckRollup: a check run or a commit status. */
export function checkState(c: { status?: string; conclusion?: string; state?: string }): CheckState {
  if (c.state)
    return c.state === "SUCCESS" ? "passed" : c.state === "FAILURE" || c.state === "ERROR" ? "failed" : "pending"
  if (c.status && c.status !== "COMPLETED") return "pending"
  if (c.conclusion && FAILED.has(c.conclusion)) return "failed"
  if (c.conclusion && PASSED.has(c.conclusion)) return "passed"
  return "pending"
}

/** one look: the snapshot, and the reviews and comments by others it holds. */
export function readPr(
  view: any,
  lineComments: any[],
  me: string | null,
): { snap: Omit<PrSnapshot, "seen">; feedback: Feedback[] } {
  const checks: Record<string, CheckState> = {}
  for (const c of view.statusCheckRollup ?? []) {
    const name = String(c.name ?? c.context ?? "check")
    checks[name] = checkState(c)
  }
  const others = (login: unknown) => typeof login === "string" && login !== me && !/^\s*$/.test(login)
  const feedback: Feedback[] = []
  for (const r of view.reviews ?? []) {
    // an approval with nothing to say needs nothing; one with words, or changes asked, does.
    if (!others(r.author?.login) || (r.state === "APPROVED" && !String(r.body ?? "").trim()) || r.state === "PENDING")
      continue
    if (r.state === "COMMENTED" && !String(r.body ?? "").trim()) continue
    feedback.push({
      id: `review:${r.id}`,
      author: r.author.login,
      kind: "review",
      state: r.state,
      body: String(r.body ?? ""),
    })
  }
  for (const c of view.comments ?? []) {
    if (!others(c.author?.login)) continue
    feedback.push({
      id: `comment:${c.id}`,
      author: c.author.login,
      kind: "comment",
      body: String(c.body ?? ""),
      url: c.url,
    })
  }
  for (const c of lineComments ?? []) {
    if (!others(c.user?.login)) continue
    feedback.push({
      id: `line:${c.id}`,
      author: c.user.login,
      kind: "line",
      body: String(c.body ?? ""),
      where: `${c.path}${c.line ? `:${c.line}` : ""}`,
      url: c.html_url,
    })
  }
  return {
    snap: {
      number: Number(view.number),
      url: String(view.url),
      state: view.state === "MERGED" ? "MERGED" : view.state === "CLOSED" ? "CLOSED" : "OPEN",
      draft: Boolean(view.isDraft),
      mergeable: String(view.mergeable ?? "UNKNOWN"),
      head: String(view.headRefOid ?? ""),
      checks,
    },
    feedback,
  }
}

/** what changed between two looks; the first look (no `prev`) is no news. */
export function prNews(
  prev: PrSnapshot | null,
  snap: Omit<PrSnapshot, "seen">,
  feedback: Feedback[],
): { news: PrNews[]; seen: string[] } {
  const seen = [...new Set([...(prev?.seen ?? []), ...feedback.map((f) => f.id)])]
  if (!prev) return { news: [], seen }
  const news: PrNews[] = []
  if (snap.state === "MERGED" && prev.state !== "MERGED") return { news: [{ type: "merged" }], seen }
  if (snap.state === "CLOSED" && prev.state !== "CLOSED") return { news: [{ type: "closed" }], seen }
  const failed = Object.entries(snap.checks)
    .filter(([name, s]) => s === "failed" && prev.checks[name] !== "failed")
    .map(([name]) => name)
  if (failed.length) news.push({ type: "checks_failed", names: failed })
  const all = Object.values(snap.checks)
  const allPassed = (c: Record<string, CheckState>) =>
    Object.values(c).length > 0 && Object.values(c).every((s) => s === "passed")
  if (all.length && allPassed(snap.checks) && !allPassed(prev.checks)) news.push({ type: "checks_passed" })
  if (snap.mergeable === "CONFLICTING" && prev.mergeable !== "CONFLICTING") news.push({ type: "conflict" })
  const fresh = feedback.filter((f) => !prev.seen.includes(f.id))
  if (fresh.length) news.push({ type: "feedback", items: fresh })
  return { news, seen }
}

/** news the agent acts on (the rest is only for the user). */
export function wakesAgent(n: PrNews): boolean {
  return n.type === "checks_failed" || n.type === "conflict" || n.type === "feedback"
}

/**
 * news still waiting for the agent (it was mid-turn) with what a later look found: nothing is
 * dropped. the latest failed checks replace earlier ones, and checks that pass since clear them.
 */
export function mergePrNews(pending: PrNews[], fresh: PrNews[]): PrNews[] {
  const failed =
    fresh.find((n) => n.type === "checks_failed") ??
    (fresh.some((n) => n.type === "checks_passed") ? undefined : pending.find((n) => n.type === "checks_failed"))
  const out: PrNews[] = failed ? [failed] : []
  if ([...pending, ...fresh].some((n) => n.type === "conflict")) out.push({ type: "conflict" })
  const items: Feedback[] = []
  for (const n of [...pending, ...fresh])
    if (n.type === "feedback") for (const f of n.items) if (!items.some((x) => x.id === f.id)) items.push(f)
  if (items.length) out.push({ type: "feedback", items })
  return out
}

/** what arco types into the agent about its PR's news. */
export function prPrompt(pr: Pick<PrSnapshot, "number" | "url">, news: PrNews[]): string {
  return prsPrompt([{ repo: "", pr, news }])
}

/**
 * what arco types into the agent about news on its pull requests: one, or (a task across several repositories) one
 * in each repository, named by its folder there.
 */
export function prsPrompt(list: { repo: string; pr: Pick<PrSnapshot, "number" | "url">; news: PrNews[] }[]): string {
  const lines: string[] = []
  for (const { repo, pr, news } of list) {
    lines.push(...newsLines(pr, news, repo))
    if (repo && news.some((n) => n.type === "checks_failed" || n.type === "conflict"))
      lines.push(`  (run git and gh for it in ${repo}/: it's that repository's pull request.)`)
  }
  lines.push(
    "Fix what's actionable, run the relevant tests, commit and push. Reply on the pull request where a reviewer asked something. If a point needs the user's decision, or you disagree with it, say so instead of changing the code.",
  )
  return lines.join("\n")
}

function newsLines(pr: Pick<PrSnapshot, "number" | "url">, news: PrNews[], repo: string): string[] {
  const lines: string[] = [`Your pull request #${pr.number}${repo ? ` in ${repo}` : ""} (${pr.url}) has news:`]
  for (const n of news) {
    if (n.type === "checks_failed")
      lines.push(
        `- ${n.names.length === 1 ? "a check failed" : `${n.names.length} checks failed`}: ${n.names.join(", ")}. Read why (gh pr checks ${pr.number}, then gh run view --log-failed for a workflow run).`,
      )
    if (n.type === "conflict")
      lines.push(
        `- it conflicts with its base branch: merge the base in, resolve the conflicts so both sides' intent is kept, and run the tests.`,
      )
    if (n.type === "feedback") {
      for (const f of n.items.slice(0, 8)) {
        const head =
          f.kind === "review"
            ? `review from ${f.author} (${(f.state ?? "").toLowerCase().replace(/_/g, " ")})`
            : f.kind === "line"
              ? `comment from ${f.author} on ${f.where}`
              : `comment from ${f.author}`
        lines.push(`- ${head}: ${clip(f.body, 1200)}`)
      }
      if (n.items.length > 8) lines.push(`- and ${n.items.length - 8} more: gh pr view ${pr.number} --comments`)
    }
  }
  return lines
}

/** one line for the user: "PR #12: 2 checks failed". */
export function prNotice(pr: Pick<PrSnapshot, "number">, news: PrNews[]): string {
  const parts = news.map((n) =>
    n.type === "checks_failed"
      ? `${n.names.length === 1 ? `check ${n.names[0]}` : `${n.names.length} checks`} failed`
      : n.type === "checks_passed"
        ? "checks passed"
        : n.type === "conflict"
          ? "conflicts with its base"
          : n.type === "feedback"
            ? `${n.items.length} new ${n.items.length === 1 ? "comment" : "comments"} from ${[...new Set(n.items.map((f) => f.author))].join(", ")}`
            : n.type,
  )
  return `PR #${pr.number}: ${parts.join(", ")}`
}

function clip(s: string, n: number) {
  const t = s.replace(/\r/g, "").trim()
  return t.length > n ? `${t.slice(0, n)}…` : t
}
