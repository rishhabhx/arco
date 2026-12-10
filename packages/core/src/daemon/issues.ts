/**
 * a project's GitHub issues, read through `gh` in its folder: listed to pick from, and one in full to start work
 * on. nothing is written to GitHub.
 */
import path from "node:path"
import { ArcoError } from "../protocol.ts"
import { gh, NO_GITHUB_REMOTE } from "./prs.ts"

export interface IssueRow {
  number: number
  title: string
  state: "open" | "closed"
  labels: string[]
  author: string | null
  comments: number
  updatedAt: number
  url: string
}

export interface IssueFull extends IssueRow {
  body: string
  /** the latest comments, oldest first, at most ten. */
  thread: { author: string | null; body: string; at: number }[]
}

const LIST_FIELDS = "number,title,state,labels,author,comments,updatedAt,url"

function needGh() {
  if (!Bun.which("gh"))
    throw new ArcoError("gh_missing", "GitHub's gh isn't installed, and arco reads issues through it.")
}

function failed(r: { err: string; out: string }): ArcoError {
  const said = (r.err.trim() || r.out.trim()).split("\n").slice(-3).join(" ").trim() || "no output"
  if (NO_GITHUB_REMOTE.test(said))
    return new ArcoError("no_github_remote", "This repository has no GitHub remote, so it has no issues.")
  if (/auth login|not logged/i.test(said))
    return new ArcoError("gh_signed_out", `gh isn't signed in: ${said}`, "gh auth login")
  return new ArcoError("gh_failed", `gh couldn't read the issues: ${said}`)
}

const rowOf = (v: any): IssueRow => ({
  number: Number(v.number),
  title: String(v.title ?? ""),
  state: String(v.state ?? "").toLowerCase() === "closed" ? "closed" : "open",
  labels: Array.isArray(v.labels) ? v.labels.map((l: any) => String(l?.name ?? l)).filter(Boolean) : [],
  author: v.author?.login ? String(v.author.login) : null,
  comments: Array.isArray(v.comments) ? v.comments.length : Number(v.comments ?? 0),
  updatedAt: Date.parse(v.updatedAt) || 0,
  url: String(v.url ?? ""),
})

export async function listIssues(
  cwd: string,
  o: { state?: "open" | "closed" | "all"; search?: string; limit?: number } = {},
): Promise<IssueRow[]> {
  needGh()
  const limit = Math.max(1, Math.min(200, Math.floor(o.limit ?? 50)))
  const args = ["issue", "list", "--json", LIST_FIELDS, "--limit", String(limit), "--state", o.state ?? "open"]
  if (o.search?.trim()) args.push("--search", o.search.trim())
  const r = await gh(path.resolve(cwd), args)
  if (r.code !== 0) throw failed(r)
  return (JSON.parse(r.out || "[]") as any[]).map(rowOf)
}

export async function getIssue(cwd: string, n: number): Promise<IssueFull> {
  needGh()
  if (!Number.isInteger(n) || n < 1) throw new ArcoError("invalid_arguments", "An issue is a number, like 42.")
  const r = await gh(path.resolve(cwd), ["issue", "view", String(n), "--json", `${LIST_FIELDS},body`])
  if (r.code !== 0) {
    if (/could not resolve|not found/i.test(r.err)) throw new ArcoError("not_found", `No issue #${n} here.`)
    throw failed(r)
  }
  const v = JSON.parse(r.out)
  const thread = (Array.isArray(v.comments) ? v.comments : []).slice(-10).map((c: any) => ({
    author: c.author?.login ? String(c.author.login) : null,
    body: String(c.body ?? ""),
    at: Date.parse(c.createdAt) || 0,
  }))
  return { ...rowOf(v), body: String(v.body ?? ""), thread }
}

/** what an agent is asked to do with an issue: the issue in its own words, then the latest of its discussion. */
export function issuePrompt(i: IssueFull): string {
  const parts = [`Work on GitHub issue #${i.number}: ${i.title}`, i.url, "", i.body.trim() || "(no description)"]
  if (i.thread.length) {
    parts.push("", "Latest comments:")
    for (const c of i.thread) parts.push("", `${c.author ?? "someone"}:`, c.body.trim())
  }
  return parts.join("\n")
}
