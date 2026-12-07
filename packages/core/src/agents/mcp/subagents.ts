/** the sub-agent tools every agent arco starts gets: start, wait for, message and pull from agents of its own. */
import { ArcoError } from "../../protocol.ts"
import { TASK_TYPES } from "../../accounts/profiles.ts"
import {
  formatPull,
  formatReport,
  formatStarted,
  formatWait,
  SUBAGENT_LIMITS,
  type ChildReport,
  type ChildView,
  type PullResult,
  type WaitResult,
} from "../../coordination/subagents.ts"
import type { AgentKind, SessionInfo } from "../../types.ts"
import type { Requester } from "../mcp.ts"
import { formatAccounts } from "./accounts.ts"

export const INSTRUCTIONS = `arco runs coding agents side by side. These tools start sub-agents (Claude Code, Codex, OpenCode, Antigravity, Grok Build or fx) that work in parallel with you, each as its own session the user can watch in arco, nested under yours.

- research sub-agents investigate read-only in your checkout and report back in their final message. Use them to explore several questions or parts of the code at once, or to get independent opinions from different agents.
- build sub-agents make changes in their own git worktree, started from your current files. When one finishes, read its summary, then pull its changes into your checkout and check them.

Give each sub-agent a self-contained task: it doesn't see this conversation. Start several in one call when the work splits; then call wait, which returns when they're done, with their results.

When the user asks you to switch, move or hand this conversation to another agent, account or model ("switch to codex", "go on with my work account", "use opus"), call move_conversation: arco does it as soon as your turn ends.`

const AGENTS = ["claude", "codex", "opencode", "antigravity", "grok", "fx"]

export const MCP_TOOLS = [
  {
    name: "start_agents",
    description: `Start up to ${SUBAGENT_LIMITS.perCall} sub-agents that work in parallel. Returns their ids at once; call wait to get their results. Each task must stand on its own (the sub-agent doesn't see your conversation). Pick the agent per task: mixing claude, codex, opencode, antigravity, grok and fx gives independent views.`,
    inputSchema: {
      type: "object",
      properties: {
        agents: {
          type: "array",
          minItems: 1,
          maxItems: SUBAGENT_LIMITS.perCall,
          items: {
            type: "object",
            properties: {
              task: {
                type: "string",
                description: "What to do: the goal, the context it needs, and what to report back.",
              },
              role: {
                type: "string",
                enum: ["research", "build"],
                description:
                  "research (default): read-only in your checkout, reports findings. build: changes files in its own worktree.",
              },
              title: { type: "string", description: "Short label shown in arco." },
              type: {
                type: "string",
                enum: TASK_TYPES.map((t) => t.id),
                description:
                  "Kind of work; the user's profile for it picks agent, model and effort when those aren't given.",
              },
              agent: { type: "string", enum: AGENTS, description: "Which agent runs it." },
              account: {
                type: "string",
                description:
                  "Which of the user's accounts it runs on: an id from list_accounts (claude:work, codex:default). Its agent follows from it. Default: the user's choice for the task type, else that agent's default account.",
              },
              model: {
                type: "string",
                description:
                  "Model for that agent, e.g. sonnet, haiku, gpt-6-luna, provider/model for OpenCode, or a name from `agy models` (Antigravity) or `grok models` (Grok Build).",
              },
              effort: {
                type: "string",
                description: "Reasoning effort (Claude, Codex, Antigravity, Grok Build), e.g. low, medium, high.",
              },
            },
            required: ["task"],
          },
        },
      },
      required: ["agents"],
    },
  },
  {
    name: "list_accounts",
    description:
      "The user's accounts arco can run agents on: each one's agent, whether it's signed in, how many agents run on it, how much of its plan's limit is used (or until when it's out), and the models it offers. Use it to pick an account and model for start_agents, and to avoid one at its limit.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "wait",
    description:
      "Wait until your sub-agents are done (finished their turn, failed on an error, or ended), then return each one's state, final message and, for build sub-agents, the files they changed. One that shows a permission or trust prompt keeps the wait going until the user answers it in arco, or until the timeout. Without ids: all of yours that are working or have news.",
    inputSchema: {
      type: "object",
      properties: {
        ids: { type: "array", items: { type: "string" }, description: "Sub-agents to wait for." },
        any: { type: "boolean", description: "Return as soon as one of them is done." },
        timeout_seconds: {
          type: "number",
          description: "Give up after this long (default 600, at most 3600); call wait again to keep waiting.",
        },
      },
    },
  },
  {
    name: "get_result",
    description: "One sub-agent's state, its full final message, and for build sub-agents the files it changed.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  },
  {
    name: "send_message",
    description:
      "Send a sub-agent a follow-up (more work, an answer, a correction). It counts as working until it ends that turn; then call wait again.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" }, message: { type: "string" } },
      required: ["id", "message"],
    },
  },
  {
    name: "pull_changes",
    description:
      "Bring a build sub-agent's changes into your checkout, as uncommitted changes, merged three ways with your own edits. Files that conflict keep both sides between conflict markers for you to resolve. Pulling again brings only what changed since.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  },
  {
    name: "move_conversation",
    description:
      'Move this conversation to another agent, account or model when the user asks you to ("switch to codex", "go on with my work account", "use opus"). arco does it as soon as this turn ends, in this same worktree: on another account or model of your agent the conversation itself goes on; another agent gets the whole conversation so far, and this session closes. Give only what changes, then reply with one short line and end your turn.',
    inputSchema: {
      type: "object",
      properties: {
        agent: {
          type: "string",
          enum: [...AGENTS, "auto"],
          description: "The agent to go on with; leave it out to stay with this one.",
        },
        account: { type: "string", description: "An account id (list_accounts has them), or auto." },
        model: { type: "string" },
        effort: { type: "string" },
        message: { type: "string", description: "What the user asked, for whoever goes on." },
      },
    },
  },
  {
    name: "list_agents",
    description: "Your sub-agents and their states.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "stop_agent",
    description:
      "Stop a sub-agent you no longer need. Its session stays in arco; a build sub-agent's worktree is kept.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  },
]

/** run one tool call; returns the text for the agent, or throws ArcoError. */
export async function callTool(request: Requester, parentId: string, name: string, args: any): Promise<string> {
  const a = args && typeof args === "object" ? args : {}
  const id = () => {
    if (typeof a.id !== "string" || !a.id.trim()) throw new ArcoError("missing_argument", "Give the sub-agent's id.")
    return a.id.trim()
  }
  switch (name) {
    case "start_agents": {
      const tasks = (Array.isArray(a.agents) ? a.agents : []).map((t: any) => ({
        task: t?.task,
        role: t?.role,
        title: t?.title,
        type: t?.type,
        agent: t?.agent,
        account: t?.account,
        model: t?.model,
        effort: t?.effort,
      }))
      const list: SessionInfo[] = await request("subagent.start", { parentId, tasks })
      return formatStarted(list)
    }
    case "wait": {
      const timeout = Number(a.timeout_seconds ?? 600)
      const w: WaitResult = await request("subagent.wait", {
        parentId,
        ids: Array.isArray(a.ids) ? a.ids.map(String) : undefined,
        any: Boolean(a.any),
        timeoutMs: (Number.isFinite(timeout) ? timeout : 600) * 1000,
      })
      return formatWait(w)
    }
    case "get_result": {
      const r: ChildReport = await request("subagent.result", { parentId, id: id() })
      return formatReport(r)
    }
    case "send_message": {
      if (typeof a.message !== "string" || !a.message.trim())
        throw new ArcoError("missing_argument", "Give the message to send.")
      const v: ChildView = await request("subagent.message", { parentId, id: id(), text: a.message })
      return `Sent to ${v.id}. Call wait to get its answer.`
    }
    case "pull_changes": {
      const which = id()
      const r: PullResult = await request("subagent.pull", { parentId, id: which })
      return formatPull(which, r)
    }
    case "list_accounts":
      return formatAccounts(await request("account.overview", { models: true }))
    case "list_agents": {
      const list: ChildView[] = await request("subagent.list", { parentId })
      if (!list.length) return "You have no sub-agents."
      return list
        .map(
          (v) =>
            `${v.id} · ${v.role} · ${v.agent}${v.model ? ` ${v.model}` : ""} · ${v.state}${v.needs ? ` (${v.needs})` : ""} · ${v.title}`,
        )
        .join("\n")
    }
    case "stop_agent": {
      const v: ChildView = await request("subagent.stop", { parentId, id: id() })
      return `Stopping ${v.id}.`
    }
    case "move_conversation": {
      const plan = await request("session.move", {
        id: parentId,
        agent: typeof a.agent === "string" ? (a.agent as AgentKind | "auto") : null,
        accountId: typeof a.account === "string" ? a.account : null,
        model: typeof a.model === "string" ? a.model : null,
        effort: typeof a.effort === "string" ? a.effort : null,
        message: typeof a.message === "string" ? a.message : null,
      })
      return plan.text
    }
  }
  throw new ArcoError("unknown_tool", `No tool ${name}.`)
}
