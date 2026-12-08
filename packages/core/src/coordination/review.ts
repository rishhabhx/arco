/**
 * cross-agent review. the reviewer works in its own detached worktree checked out at a snapshot
 * of the author's work (committed + uncommitted), so it can read, build and test freely without
 * touching the author's files. the hand-off is a file, which works the same for every agent.
 */
import path from "node:path"
import { existsSync, readFileSync } from "node:fs"
import type { AgentKind, SessionInfo } from "../types.ts"

export const REVIEW_FILE = "ARCO_REVIEW.md"

/**
 * `repos`: where the author's branch left its base in each repository it works in: one, named "", for a session in
 * one repository; one per repository, by its folder, for a task across several (the reviewer's checkout is then a
 * folder holding a snapshot of each).
 */
export function reviewPrompt(opts: {
  author: SessionInfo
  repos: { name: string; mergeBase: string; changed: boolean }[]
  guidelines: string | null
}) {
  const { author } = opts
  const task = author.prompt ? `\nThe author was asked to do this:\n"""\n${author.prompt}\n"""\n` : ""
  const across = opts.repos.some((r) => r.name)
  const where = across
    ? [
        `The work spans several repositories, each its own git history. This folder holds a snapshot of each one's branch`,
        `including uncommitted changes, in a folder named after it. See each one's change with:`,
        ...opts.repos.map(
          (r) =>
            `  git -C ${r.name} diff ${r.mergeBase.slice(0, 12)} HEAD${r.changed ? "" : "   (no changes here; it's there to read)"}`,
        ),
        `Check that the repositories' changes fit together (an API one changes and another calls, shared names and`,
        `formats), not only each on its own.`,
      ]
    : [
        `This checkout is a snapshot of their branch including uncommitted changes. See the full change with:`,
        `  git diff ${opts.repos[0]!.mergeBase.slice(0, 12)} HEAD`,
      ]
  return [
    `You are reviewing another coding agent's work (${author.agent}, task "${author.title}").`,
    ...where,
    task,
    `Review for correctness bugs first, then missed requirements, then risky or unclear code. Verify claims by`,
    `reading code and running tests where that is cheap. Do not edit project files.`,
    opts.guidelines ? `\nProject review guidelines:\n${opts.guidelines}\n` : "",
    across
      ? `When finished, write your review to ${REVIEW_FILE} in this folder (the one holding the repositories, not inside one), in this format:`
      : `When finished, write your review to ${REVIEW_FILE} in the repository root, in this format:`,
    `  VERDICT: approve | changes_requested`,
    `  then one finding per item: "- [severity] path:line - what is wrong and why", severity in {high, medium, low}.`,
    across ? `  Paths start with the repository's folder (${opts.repos[0]!.name}/…).` : "",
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

/** prefer a different provider than the author, for a genuinely independent second opinion. */
export function pickReviewer(author: AgentKind, installed: AgentKind[]): AgentKind {
  const order: AgentKind[] = ["claude", "codex", "opencode", "antigravity", "grok", "fx"]
  const others = order.filter((k) => k !== author && installed.includes(k))
  return others[0] ?? (installed.includes(author) ? author : (order.find((k) => installed.includes(k)) ?? author))
}
