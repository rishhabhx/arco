/**
 * the arco agent's tools: arco itself, for an agent that runs it for the user. what's going on, the projects and
 * sessions, starting sessions and talking to them, waiting on them, moving them to another account or agent, review,
 * merge, accounts and usage, and any arco command. the agent's words about all this are in coordination/orchestrator.ts.
 */
import path from "node:path"
import { ArcoError } from "../../protocol.ts"
import { TASK_TYPES } from "../../accounts/profiles.ts"
import { selfCommand } from "../../platform/paths.ts"
import { capture } from "../../platform/capture.ts"
import { formatCost, formatLimits, formatTokens } from "../../accounts/usage.ts"
import { childView } from "../../coordination/subagents.ts"
import { isInside, sessionHome } from "../../coordination/projects.ts"
import { formatSessionReport, sessionLine, type SessionReport } from "../../coordination/orchestrator.ts"
import type { AgentKind, ProjectView, SessionInfo } from "../../types.ts"
import type { Requester } from "../mcp.ts"
import { formatAccounts } from "./accounts.ts"

export const AGENT_MCP_INSTRUCTIONS =
  "These tools run arco for the user: its projects, the coding sessions in them, the user's accounts. Start with overview to see what's going on. Sessions you start report back to you as [arco] messages."

/** for an agent arco didn't start (arco mcp --outside): nothing is typed into it, so it hears back by waiting. */
export const OUTSIDE_MCP_INSTRUCTIONS =
  "arco runs coding agents (Claude Code, Codex, OpenCode and others) side by side for the user, each in its own git worktree, and these tools drive it: its projects, the sessions in them, the user's accounts. Start with overview to see what's going on. A session you start works on its own; wait_for_sessions tells you when it finishes its turn or needs the user, and session_details has its work. Merge, stop or remove a session only when the user asked."

const AGENTS = ["claude", "codex", "opencode", "antigravity", "grok", "fx"]
const id = { type: "string", description: "The session's id, as overview or list_sessions give it." }

export const AGENT_TOOLS = [
  {
    name: "overview",
    description:
      "What's going on: each project's sessions (working, finished, needing the user, at their limit), and the user's accounts with how much of each one's limit is used.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "list_projects",
    description: "The user's saved projects: each one's name, folder and the git repositories in it.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "list_sessions",
    description:
      "The sessions arco runs, one line each: id, title, agent and account, branch, and what it's doing. Without a project: all of them.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "A project's name (list_projects), to list only its sessions." },
        include_done: { type: "boolean", description: "Also list the ones marked done (default false)." },
      },
    },
  },
  {
    name: "session_details",
    description:
      "One session in full: its state and what it needs, its last message, the files it changed, and the end of its screen.",
    inputSchema: { type: "object", properties: { id }, required: ["id"] },
  },
  {
    name: "start_session",
    description:
      "Start a coding session on a task, in a project, usually in its own git worktree and branch. Returns its id at once; it reports back to you when it finishes its turn or needs the user. The prompt must stand on its own: the agent doesn't see this conversation. Work that follows on from a session's own goes to that session instead (send_message).",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "The task: the goal, the context it needs, and how to tell it's done." },
        project: { type: "string", description: "A project's name (list_projects). Or give path." },
        repo: {
          type: "string",
          description: "Within a project of several repositories: which one (its folder, as list_projects shows it).",
        },
        repos: {
          type: "array",
          items: { type: "string" },
          description:
            "Within a project of several repositories, for work that changes more than one: which (their folders). It gets a folder of its own with a worktree of each, all on one branch.",
        },
        path: { type: "string", description: "A folder to work in, instead of a project." },
        title: { type: "string", description: "A short title shown in arco." },
        type: {
          type: "string",
          enum: TASK_TYPES.map((t) => t.id),
          description: "The kind of work: the user's profile for it picks agent, account, model and effort not given.",
        },
        agent: { type: "string", enum: AGENTS },
        account: { type: "string", description: "An account id from list_accounts (claude:work); its agent follows." },
        model: { type: "string" },
        effort: { type: "string" },
        worktree: {
          type: "boolean",
          description: "Its own git worktree and branch (default, in a repository); false works in the folder itself.",
        },
      },
      required: ["prompt"],
    },
  },
  {
    name: "send_message",
    description:
      "Give a session more work, an answer or a correction. Typed in now if it waits; otherwise queued for after its current turn.",
    inputSchema: { type: "object", properties: { id, message: { type: "string" } }, required: ["id", "message"] },
  },
  {
    name: "wait_for_sessions",
    description:
      "Wait until the sessions finish their turn, need the user, fail, hit their limit or end (any: until one does), then report each.",
    inputSchema: {
      type: "object",
      properties: {
        ids: { type: "array", items: { type: "string" } },
        any: { type: "boolean" },
        timeout_seconds: { type: "number", description: "Default 600, at most 3600; wait again to keep waiting." },
      },
      required: ["ids"],
    },
  },
  {
    name: "stop_session",
    description: "Stop a session's agent. Its worktree and conversation stay; resume_session goes on with it.",
    inputSchema: { type: "object", properties: { id }, required: ["id"] },
  },
  {
    name: "resume_session",
    description: "Start a stopped session's agent again on its conversation, or go on now with one held by its limit.",
    inputSchema: { type: "object", properties: { id }, required: ["id"] },
  },
  {
    name: "switch_session",
    description:
      "Go on with the same conversation on another account of the same agent, or another model or effort (between turns).",
    inputSchema: {
      type: "object",
      properties: { id, account: { type: "string" }, model: { type: "string" }, effort: { type: "string" } },
      required: ["id"],
    },
  },
  {
    name: "hand_off",
    description:
      "Hand a session's task to another agent (or account) in the same worktree: the old one stops, the new one is given the whole conversation and goes on.",
    inputSchema: {
      type: "object",
      properties: {
        id,
        agent: { type: "string", enum: [...AGENTS, "auto"] },
        account: { type: "string" },
        model: { type: "string" },
        effort: { type: "string" },
        message: { type: "string", description: "A note for the next agent." },
      },
      required: ["id"],
    },
  },
  {
    name: "review_session",
    description:
      "Have another agent review a session's changes; the review comes back as its own session, which can then be sent to the author.",
    inputSchema: {
      type: "object",
      properties: { id, agent: { type: "string", enum: [...AGENTS, "auto"] } },
      required: ["id"],
    },
  },
  {
    name: "merge_session",
    description:
      "Merge a session's branch into its base (its uncommitted work is committed first). Only when the user asked for it.",
    inputSchema: { type: "object", properties: { id }, required: ["id"] },
  },
  {
    name: "remove_session",
    description:
      "Take a finished session out of arco, once the user agreed: its agent stops and the worktree arco made for it goes; its branch and commits stay. Refused while it works or its worktree has uncommitted changes.",
    inputSchema: { type: "object", properties: { id }, required: ["id"] },
  },
  {
    name: "mark_done",
    description: "Mark a session done (or not done again, with done false).",
    inputSchema: { type: "object", properties: { id, done: { type: "boolean" } }, required: ["id"] },
  },
  {
    name: "list_accounts",
    description:
      "The user's accounts: each one's agent, whether it's signed in, how many sessions run on it, how much of its limit is used, and its models.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "usage",
    description: "Tokens, cost and plan limits, per account and per agent, as far as arco knows them.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "run_arco",
    description:
      'Run an arco command and get its result as JSON: anything the other tools don\'t cover (help lists the commands; e.g. args ["pr", "<id>"], ["schedules"], ["skills", "ls"]). Not for the daemon itself, updates or sign-ins.',
    inputSchema: {
      type: "object",
      properties: {
        args: { type: "array", items: { type: "string" }, description: "The command's words, without arco." },
      },
      required: ["args"],
    },
  },
  {
    name: "move_conversation",
    description:
      'Move this chat (you) to another agent, account, model or effort when the user asks ("switch to codex", "use opus", "go on with my work account"). Your next turn runs there, and the whole conversation goes with it. Give only what changes, then reply with one short line.',
    inputSchema: {
      type: "object",
      properties: {
        agent: { type: "string", enum: ["claude", "codex", "opencode", "antigravity", "grok", "fx"] },
        account: { type: "string", description: "An account id (list_accounts has them)." },
        model: { type: "string" },
        effort: { type: "string" },
      },
    },
  },
]

/** the tools the agent may call without asking the user, where its agent asks per tool: they read, or start work. */
/** the tools an agent arco didn't start gets: the arco agent's, but for moving a chat it isn't. */
export function outsideTools() {
  return AGENT_TOOLS.filter((t) => t.name !== "move_conversation")
}

export const AGENT_TOOLS_UNASKED = [
  "overview",
  "list_projects",
  "list_sessions",
  "session_details",
  "start_session",
  "send_message",
  "wait_for_sessions",
  "resume_session",
  "review_session",
  "mark_done",
  "list_accounts",
  "usage",
  "move_conversation",
  "read_conversation",
  "pr_status",
  "ci_logs",
  "ci_rerun",
]

/** arco commands run_arco won't run: the daemon, updates, sign-ins and keys, and what only a person can drive. */
const REFUSED = new Set(["daemon", "update", "uninstall", "mcp", "hook", "attach", "open", "acp-bridge", "login"])
const REFUSED_ACCOUNT = new Set(["login", "logout", "key", "rm", "remove"])

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined)

function needId(a: any): string {
  const v = str(a.id)
  if (!v) throw new ArcoError("missing_argument", "Give the session's id.")
  return v
}

/** the sessions to talk about: arco's own and, briefly, agents it only watches. */
async function sessions(request: Requester): Promise<SessionInfo[]> {
  return ((await request("session.list", {})) as SessionInfo[]).filter((s) => s.kind !== "login")
}

function line(s: SessionInfo): string {
  const v = childView(s)
  return sessionLine(s, v.state, v.needs)
}

function inProject(s: SessionInfo, p: ProjectView): boolean {
  return isInside(p.path, sessionHome(s))
}

/** the accounts, without counting the arco agent's own session as one of the agents running on its account. */
async function accountsBut(request: Requester, me: string | null, models: boolean) {
  const [rows, mine] = await Promise.all([
    request("account.overview", { models }),
    (me ? request("session.get", { id: me }).catch(() => null) : Promise.resolve(null)) as Promise<SessionInfo | null>,
  ])
  const live = mine && ["starting", "working", "waiting"].includes(mine.status)
  return rows.map((r) => (live && r.id === mine.accountId ? { ...r, running: Math.max(0, r.running - 1) } : r))
}

async function overview(request: Requester, me: string | null): Promise<string> {
  const [projects, all, accounts] = await Promise.all([
    request("project.list") as Promise<ProjectView[]>,
    sessions(request),
    accountsBut(request, me, false),
  ])
  const out: string[] = []
  const live = all.filter((s) => s.kind !== "external" && !s.done)
  const shown = new Set<string>()
  for (const p of projects) {
    const mine = live.filter((s) => inProject(s, p))
    out.push(`## ${p.name} (${p.path})${p.exists ? "" : " — folder missing"}`)
    if (!mine.length) out.push("no sessions")
    for (const s of mine) {
      out.push(line(s))
      shown.add(s.id)
    }
  }
  const elsewhere = live.filter((s) => !shown.has(s.id) && s.meta.orchestrator !== true)
  if (elsewhere.length) out.push("## elsewhere", ...elsewhere.map(line))
  const outside = all.filter((s) => s.kind === "external" && s.status !== "idle")
  if (outside.length)
    out.push(
      "## agents arco didn't start (it watches them; it can't type into them)",
      ...outside.map((s) => `${s.id} · ${s.agent} · ${s.title} · ${String(s.meta.where ?? "")} · ${s.status}`),
    )
  const done = all.filter((s) => s.done && s.kind !== "external").length
  if (done) out.push(`(${done} session${done === 1 ? "" : "s"} marked done; list_sessions include_done shows them)`)
  out.push("", "## accounts", formatAccounts(accounts))
  return out.join("\n")
}

/** the folder a new session works in: a project (and one of its repositories), or a path. */
const repoList = (a: any): string[] =>
  Array.isArray(a.repos) ? a.repos.map(String).filter((x: string) => x.trim()) : []

async function whereTo(request: Requester, a: any): Promise<string> {
  const given = str(a.path)
  if (given) return path.resolve(given)
  const name = str(a.project)
  if (!name) throw new ArcoError("missing_argument", "Which project? Give its name (list_projects), or a path.")
  const projects = (await request("project.list")) as ProjectView[]
  const p = projects.find((x) => x.id === name || x.name.toLowerCase() === name.toLowerCase())
  if (!p) throw new ArcoError("not_found", `No project ${name}; list_projects names them.`)
  // a task across several of a project's repositories works from the project's folder.
  if (repoList(a).length) return p.path
  const repo = str(a.repo)
  if (repo) {
    const r = p.repos.find((x) => x.rel === repo || path.basename(x.path) === repo || x.path === repo)
    if (!r)
      throw new ArcoError("not_found", `${p.name} has no repository ${repo}: ${p.repos.map((x) => x.rel).join(", ")}.`)
    return r.path
  }
  // a folder of several repositories: the session needs one of them.
  if (p.repos.length > 1 && !p.repos.some((r) => r.rel === "."))
    throw new ArcoError(
      "missing_argument",
      `${p.name} holds ${p.repos.length} repositories (${p.repos.map((r) => r.rel).join(", ")}): say which with repo, or repos for work across several.`,
    )
  return p.repos.length === 1 ? p.repos[0]!.path : p.path
}

/** an arco command, run as the user would with --json: its result, or what went wrong. */
async function runArco(args: unknown): Promise<string> {
  const words = (Array.isArray(args) ? args : []).map(String).filter((w) => w !== "--json")
  if (!words.length) throw new ArcoError("missing_argument", 'Give the command\'s words, e.g. ["ls"].')
  if (REFUSED.has(words[0]!) || (words[0] === "account" && REFUSED_ACCOUNT.has(words[1] ?? "")))
    throw new ArcoError(
      "refused",
      `arco ${words.slice(0, 2).join(" ")} isn't for the arco agent: it's for the user to run (it stops agents, signs in, or needs a terminal).`,
    )
  const r = await capture([...selfCommand(), ...words, "--json"], { env: process.env, timeoutMs: 120_000 })
  const cut = (s: string) => (s.length > 20_000 ? `${s.slice(0, 20_000)}\n… ${s.length - 20_000} more characters` : s)
  if (r.timedOut) return `arco ${words.join(" ")} didn't finish within 2 minutes.`
  if (r.code !== 0) return `arco ${words.join(" ")} failed (exit ${r.code}):\n${cut(r.err.trim() || r.out.trim())}`
  return cut(r.out.trim() || "(done, no output)")
}

/**
 * one of the arco agent's tools: the text for it, or an ArcoError. `me` is the arco agent's own session, null for an
 * agent arco didn't start (arco mcp --outside).
 */
export async function callAgentTool(request: Requester, me: string | null, name: string, args: any): Promise<string> {
  const a = args && typeof args === "object" ? args : {}
  switch (name) {
    case "overview":
      return overview(request, me)
    case "list_projects": {
      const ps = (await request("project.list")) as ProjectView[]
      if (!ps.length)
        return 'No projects saved. The user adds one in arco\'s Projects tab, or: run_arco ["project", "add", "<folder>"].'
      return ps
        .map(
          (p) =>
            `${p.name} · ${p.path}${p.exists ? "" : " (folder missing)"}\n  repositories: ${p.repos.map((r) => `${r.rel}${r.branch ? ` (${r.branch})` : ""}`).join(", ") || "none"}`,
        )
        .join("\n")
    }
    case "list_sessions": {
      let list = (await sessions(request)).filter((s) => s.kind !== "external" && s.id !== me)
      if (!a.include_done) list = list.filter((s) => !s.done)
      const want = str(a.project)
      if (want) {
        const p = ((await request("project.list")) as ProjectView[]).find(
          (x) => x.id === want || x.name.toLowerCase() === want.toLowerCase(),
        )
        if (!p) throw new ArcoError("not_found", `No project ${want}; list_projects names them.`)
        list = list.filter((s) => inProject(s, p))
      }
      return list.length ? list.map(line).join("\n") : "No sessions."
    }
    case "session_details":
      return formatSessionReport((await request("session.report", { id: needId(a) })) as SessionReport)
    case "start_session": {
      const prompt = str(a.prompt)
      if (!prompt) throw new ArcoError("missing_argument", "Give the session its task (prompt).")
      const account = str(a.account)
      const agent = (str(a.agent) ?? (account?.includes(":") ? account.split(":")[0] : undefined)) as
        | AgentKind
        | undefined
      const s: SessionInfo = await request("agent.session", {
        from: me,
        cwd: await whereTo(request, a),
        prompt,
        title: str(a.title),
        taskType: str(a.type) as any,
        agent,
        accountId: account,
        model: str(a.model),
        effort: str(a.effort),
        ...(typeof a.worktree === "boolean" ? { worktree: a.worktree } : {}),
        ...(repoList(a).length ? { repos: repoList(a) } : {}),
      })
      const back = me
        ? "It tells you when it finishes its turn or needs the user."
        : `wait_for_sessions ["${s.id}"] tells you when it finishes its turn or needs the user.`
      return `Started ${s.id} · ${s.agent}${s.accountId ? ` on ${s.accountId}` : ""}${typeof s.meta.model === "string" ? ` (${s.meta.model})` : ""} · "${s.title}"${s.branch ? ` on branch ${s.branch}` : ""} in ${s.worktreePath}. ${back}`
    }
    case "send_message": {
      const text = str(a.message)
      if (!text) throw new ArcoError("missing_argument", "Give the message.")
      const r = await request("session.queue", { id: needId(a), text })
      return r.sent
        ? `Typed into ${a.id}.`
        : `Queued for ${a.id}: it goes in after its current turn (${r.queue.length} waiting).`
    }
    case "wait_for_sessions": {
      const ids = Array.isArray(a.ids) ? a.ids.map(String) : []
      const t = Number(a.timeout_seconds ?? 600)
      const w = await request("session.wait", {
        ids,
        any: Boolean(a.any),
        timeoutMs: (Number.isFinite(t) ? t : 600) * 1000,
      })
      const parts = (w.sessions as SessionReport[]).map((r) => formatSessionReport(r, 3000))
      if (w.timedOut) parts.push("Timed out before all of them were done: wait again to keep waiting.")
      return parts.join("\n\n")
    }
    case "stop_session":
      await request("session.stop", { id: needId(a) })
      return `Stopping ${a.id}; resume_session goes on with it.`
    case "resume_session": {
      const s: SessionInfo = await request("session.resume", { id: needId(a) })
      return `${s.id} is ${s.status}.`
    }
    case "switch_session": {
      const s: SessionInfo = await request("session.switch", {
        id: needId(a),
        ...(str(a.account) ? { accountId: str(a.account) } : {}),
        ...(str(a.model) ? { model: str(a.model) } : {}),
        ...(str(a.effort) ? { effort: str(a.effort) } : {}),
      })
      return `${s.id} goes on with ${[s.accountId, s.meta.model, s.meta.effort].filter(Boolean).join(", ")}.`
    }
    case "hand_off": {
      const agent = str(a.agent) ?? (str(a.account)?.split(":")[0] as string | undefined) ?? "auto"
      const s: SessionInfo = await request("session.handoff", {
        id: needId(a),
        agent: agent as AgentKind | "auto",
        accountId: str(a.account) ?? null,
        model: str(a.model),
        effort: str(a.effort),
        message: str(a.message),
      })
      return `${s.id} (${s.agent}${s.accountId ? ` on ${s.accountId}` : ""}) took over ${a.id}'s task, given its whole conversation.`
    }
    case "review_session": {
      const s: SessionInfo = await request("session.review", {
        id: needId(a),
        agent: (str(a.agent) ?? "auto") as AgentKind | "auto",
      })
      return `${s.agent} reviews ${a.id} in ${s.id}; session_details ${s.id} has the review once it's done.`
    }
    case "merge_session": {
      const r: any = await request("session.merge", { id: needId(a) })
      if (r.status === "conflict")
        return `${a.id} conflicts with ${r.target} in ${(r.files ?? []).join(", ")}; nothing changed. The user can bring ${r.target} into the session for its agent to resolve (M on the dashboard).`
      return r.status === "merged" ? `Merged ${a.id} into ${r.target}.` : `${a.id} is already in ${r.target}.`
    }
    case "remove_session": {
      const r = await request("session.remove", { id: needId(a), worktree: true, deleteBranch: false, safe: true })
      return r.external
        ? `${r.id} is off the list (arco didn't start it; it's listed again if it goes on).`
        : `Removed ${r.id}; its branch and commits stay.`
    }
    case "mark_done": {
      const s: SessionInfo = await request("session.done", { id: needId(a), done: a.done !== false })
      return `${s.id} is ${s.done ? "done" : "not done"}.`
    }
    case "list_accounts":
      return formatAccounts(await accountsBut(request, me, true))
    case "usage": {
      const u = await request("usage.summary", {})
      const rows = [u.total, ...u.providers, ...u.accounts]
      return [
        u.scope,
        ...rows.map(
          (r) =>
            `${r.key}: ${r.sessions} session(s) · tokens ${formatTokens(r)} · cost ${formatCost(r)} · limits ${formatLimits(r)}`,
        ),
      ].join("\n")
    }
    case "move_conversation": {
      if (!me) throw new ArcoError("unknown_tool", "No tool move_conversation.")
      const plan = await request("session.move", {
        id: me,
        agent: (str(a.agent) as AgentKind | undefined) ?? null,
        accountId: str(a.account) ?? null,
        model: str(a.model) ?? null,
        effort: str(a.effort) ?? null,
      })
      return plan.text
    }
    case "run_arco":
      return runArco(a.args)
  }
  throw new ArcoError("unknown_tool", `No tool ${name}.`)
}
