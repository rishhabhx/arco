/**
 * the pull request tools: how a session's pull request stands, the logs of its failed checks, running them again,
 * bringing its base branch in, and merging it at the head the agent looked at (daemon/prtools.ts). every agent arco
 * starts has them for its own pull request; the arco agent, and agents arco didn't start, name the session.
 */
import { ArcoError } from "../../protocol.ts"
import type { Requester } from "../mcp.ts"
import { formatStatus, type PrStatus } from "../../coordination/prstatus.ts"

/** the tools that change the pull request: an agent asks the user before these, where it asks per tool. */
export const PR_TOOLS_ASKED = ["pr_merge"]

const repo = {
  type: "string",
  description: "In a task across several repositories: which one's pull request (its folder).",
}

/** the tools; with `id`, each names the session whose pull request it means. */
export function prTools(withId: boolean): object[] {
  const id = withId ? { id: { type: "string", description: "The session's id." } } : {}
  const required = withId ? ["id"] : []
  return [
    {
      name: "pr_status",
      description: `How ${withId ? "a session's" : "your branch's"} pull request stands on GitHub: open or merged, mergeable or conflicting, review, auto-merge, and each check that hasn't passed. Its head is noted as the one pr_merge may merge.`,
      inputSchema: { type: "object", properties: { ...id, repo }, required },
    },
    {
      name: "ci_logs",
      description:
        "The logs of the pull request's failed checks: for each failed GitHub Actions job, the end of its failed steps' output (other checks give their link). Read them before fixing a failure.",
      inputSchema: {
        type: "object",
        properties: {
          ...id,
          repo,
          check: { type: "string", description: "Only the checks whose name contains this (any state)." },
        },
        required,
      },
    },
    {
      name: "ci_rerun",
      description:
        "Run the pull request's failed GitHub Actions jobs again, for a failure that isn't the code's (a flaky test, a runner that went away).",
      inputSchema: { type: "object", properties: { ...id, repo }, required },
    },
    {
      name: "pr_update_branch",
      description:
        "Bring the base branch into the pull request's branch on GitHub (a merge commit; rebase: true rebases it instead). Pull it into your checkout afterwards before you go on.",
      inputSchema: {
        type: "object",
        properties: { ...id, repo, rebase: { type: "boolean" } },
        required,
      },
    },
    {
      name: "pr_merge",
      description:
        "Merge the pull request on GitHub, only when the user asked for it. Call pr_status first: arco merges only the head you saw, and refuses if anything was pushed since. auto: true lets GitHub merge it once its required checks pass.",
      inputSchema: {
        type: "object",
        properties: {
          ...id,
          repo,
          method: {
            type: "string",
            enum: ["squash", "merge", "rebase"],
            description: "Default: what the repository allows, squash first.",
          },
          auto: { type: "boolean" },
        },
        required,
      },
    },
  ]
}

export const PR_TOOL_NAMES = prTools(false).map((t) => (t as { name: string }).name)

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined)

/** a pull request tool: its text, null when it isn't one, or an ArcoError. `session` is the session it means. */
export async function callPrTool(request: Requester, session: string, name: string, args: any): Promise<string | null> {
  if (!PR_TOOL_NAMES.includes(name)) return null
  const a = args && typeof args === "object" ? args : {}
  if (!session) throw new ArcoError("missing_argument", "Give the session's id.")
  const base = { id: session, repo: str(a.repo) ?? null }
  switch (name) {
    case "pr_status":
      return formatStatus((await request("pr.status", base)) as PrStatus)
    case "ci_logs": {
      const r = await request("pr.logs", { ...base, check: str(a.check) ?? null })
      if (!r.logs.length) return `${formatStatus(r.status)}\n\nNo failed checks.`
      return [
        formatStatus(r.status),
        ...r.logs.map((l) => `\n## ${l.check}${l.url ? ` (${l.url})` : ""}\n${l.log ?? `(${l.note ?? "no log"})`}`),
      ].join("\n")
    }
    case "ci_rerun": {
      const r = await request("pr.rerun", base)
      return `Running the failed jobs of ${r.runs.length} workflow run${r.runs.length === 1 ? "" : "s"} again (${r.runs.join(", ")}) on #${r.status.number}.${r.skipped.length ? ` Not GitHub Actions, so not run again: ${r.skipped.join(", ")}.` : ""} pr_status shows them as they finish.`
    }
    case "pr_update_branch": {
      const r = await request("pr.update", { ...base, rebase: a.rebase === true })
      return `Brought ${r.status.base} into #${r.status.number} (${r.how}); its head is now ${r.status.head.slice(0, 12)}. Pull the branch into your checkout before you change it again.`
    }
    case "pr_merge": {
      const r = await request("pr.merge", { ...base, method: str(a.method) ?? null, auto: a.auto === true })
      if (r.auto && r.status.state !== "MERGED")
        return `#${r.status.number} merges (${r.method}) once its required checks pass: auto-merge is on.`
      return `Merged #${r.status.number} into ${r.status.base} (${r.method}).`
    }
  }
  return null
}
