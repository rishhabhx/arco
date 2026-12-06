/**
 * Cross-agent review. The reviewer works in its own detached worktree checked out at a snapshot
 * of the author's work (committed + uncommitted), so it can read, build and test freely without
 * touching the author's files. The hand-off is a file, which works the same for every agent.
 */
import path from "node:path"
import { existsSync, readFileSync } from "node:fs"
import type { AgentKind, SessionInfo } from "../types.ts"

export const REVIEW_FILE = "ARCO_REVIEW.md"

export function reviewPrompt(opts: {
  author: SessionInfo
  mergeBase: string
  snapshot: string
  guidelines: string | null
}) {
  const { author } = opts
  const task = author.prompt ? `\nThe author was asked to do this:\n"""\n${author.prompt}\n"""\n` : ""
  return [
    `You are reviewing another coding agent's work (${author.agent}, task "${author.title}").`,
    `This checkout is a snapshot of their branch including uncommitted changes. See the full change with:`,
    `  git diff ${opts.mergeBase.slice(0, 12)} HEAD`,
    task,
    `Review for correctness bugs first, then missed requirements, then risky or unclear code. Verify claims by`,
    `reading code and running tests where that is cheap. Do not edit project files.`,
    opts.guidelines ? `\nProject review guidelines:\n${opts.guidelines}\n` : "",
    `When finished, write your review to ${REVIEW_FILE} in the repository root, in this format:`,
    `  VERDICT: approve | changes_requested`,
    `  then one finding per item: "- [severity] path:line - what is wrong and why", severity in {high, medium, low}.`,
    `Keep it specific; skip praise and style nits.`,
  ]
    .filter((l) => l !== "")
    .join("\n")
}

export interface ReviewResult {
  verdict: "approve" | "changes_requested" | "unknown"
  body: string
}

export function readReview(worktree: string): ReviewResult | null {
  const file = path.join(worktree, REVIEW_FILE)
  if (!existsSync(file)) return null
  const body = readFileSync(file, "utf8").trim()
  const m = body.match(/VERDICT:\s*(approve|changes_requested)/i)
  return { verdict: (m?.[1]?.toLowerCase() as ReviewResult["verdict"]) ?? "unknown", body }
}

export function feedbackPrompt(reviewer: AgentKind, review: ReviewResult) {
  return [
    `A reviewer (${reviewer}) looked at your changes. Address the findings that are valid and say which ones you`,
    `disagree with and why. Then summarize what you changed.`,
    ``,
    review.body,
  ].join("\n")
}

/** Prefer a different provider than the author, for a genuinely independent second opinion. */
export function pickReviewer(author: AgentKind, installed: AgentKind[]): AgentKind {
  const order: AgentKind[] = ["claude", "codex", "opencode", "antigravity", "grok", "fx"]
  const others = order.filter((k) => k !== author && installed.includes(k))
  return others[0] ?? (installed.includes(author) ? author : (order.find((k) => installed.includes(k)) ?? author))
}
