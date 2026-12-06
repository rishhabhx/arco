/**
 * `arco mcp`: the arco tools, as a Model Context Protocol server on stdio (newline-delimited
 * JSON-RPC). arco gives it to every agent it starts, so Claude Code, Codex and OpenCode can start
 * sub-agents of any kind, wait for them, read what they found, and pull in what they built.
 *
 * the parent is the session the agent runs in (ARCO_SESSION_ID); the work goes through the daemon,
 * so every sub-agent is a real session the user sees nested under its parent. nothing but protocol
 * messages is ever written to stdout.
 */
import { ArcoError } from "../protocol.ts"
import { VERSION } from "../version.ts"
import { TASK_TYPES } from "../accounts/profiles.ts"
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
} from "../coordination/subagents.ts"
import type { SessionInfo } from "../types.ts"
import type { Method, ParamsArg, Result } from "../api.ts"
import type { AccountOverview } from "../daemon/handlers/accounts.ts"

/** a daemon request, as ArcoClient.request makes it. */
export type Requester = <M extends Method>(method: M, ...params: ParamsArg<M>) => Promise<Result<M>>

const INSTRUCTIONS = `arco runs coding agents side by side. These tools start sub-agents (Claude Code, Codex, OpenCode, Antigravity, Grok Build or fx) that work in parallel with you, each as its own session the user can watch in arco, nested under yours.

- research sub-agents investigate read-only in your checkout and report back in their final message. Use them to explore several questions or parts of the code at once, or to get independent opinions from different agents.
- build sub-agents make changes in their own git worktree, started from your current files. When one finishes, read its summary, then pull its changes into your checkout and check them.

Give each sub-agent a self-contained task: it doesn't see this conversation. Start several in one call when the work splits; then call wait, which returns when they're done, with their results.`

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
  }
  throw new ArcoError("unknown_tool", `No tool ${name}.`)
}

/** when a time comes, said for an agent: the clock time and how long from now. */
export function untilText(at: number, now = Date.now()): string {
  const mins = Math.max(0, Math.round((at - now) / 60_000))
  const left = mins >= 60 ? `${Math.floor(mins / 60)}h ${mins % 60}m` : `${mins}m`
  const when = new Date(at).toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" })
  return `${when} (in ${left})`
}

/** the accounts, one line each, with their models under them: for an agent choosing where to run work. */
export function formatAccounts(rows: AccountOverview[], now = Date.now()): string {
  if (!rows.length) return "arco has no accounts."
  const lines: string[] = []
  for (const provider of [...new Set(rows.map((r) => r.provider))]) {
    const mine = rows.filter((r) => r.provider === provider)
    for (const r of mine) {
      const sign = r.signedIn === true ? "signed in" : r.signedIn === false ? "not signed in" : "sign-in unknown"
      const limit = r.limit.limited
        ? r.limit.resetAt
          ? `at its limit until ${untilText(r.limit.resetAt, now)}`
          : "at its limit (reset time unknown)"
        : r.limit.usedPercent !== null
          ? `${r.limit.usedPercent}% of its limit used`
          : "limit use unknown"
      const parts = [
        `${r.id}${r.isDefault ? " (default)" : ""}`,
        `${provider}${r.gateway ? ` via ${r.gateway}` : ""}`,
        r.installed ? null : "agent not installed",
        `${sign}${r.plan ? ` (${r.plan})` : ""}`,
        r.running ? `${r.running} running` : null,
        limit,
      ]
      lines.push(parts.filter(Boolean).join(" · "))
    }
    const models = mine[0]?.models
    if (models?.length) lines.push(`  ${provider} models: ${models.join(", ")}`)
  }
  return lines.join("\n")
}

interface RpcMessage {
  jsonrpc?: string
  id?: string | number | null
  method?: string
  params?: any
}

/**
 * serve MCP on the given streams until input ends. requests are answered concurrently, so a long
 * wait doesn't hold up a list call.
 */
export async function serveMcp(opts: {
  parentId: string | null
  request: Requester
  input: ReadableStream<Uint8Array>
  write: (line: string) => void
}) {
  const send = (msg: unknown) => opts.write(JSON.stringify(msg) + "\n")
  const reply = (id: RpcMessage["id"], result: unknown) => send({ jsonrpc: "2.0", id, result })
  const fail = (id: RpcMessage["id"], code: number, message: string) =>
    send({ jsonrpc: "2.0", id, error: { code, message } })

  const handle = async (m: RpcMessage) => {
    if (!m || typeof m !== "object" || typeof m.method !== "string") return
    // notifications (initialized, cancelled) need no answer.
    if (m.id === undefined || m.id === null) return
    switch (m.method) {
      case "initialize":
        return reply(m.id, {
          protocolVersion: typeof m.params?.protocolVersion === "string" ? m.params.protocolVersion : "2025-06-18",
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "arco", version: VERSION },
          ...(opts.parentId ? { instructions: INSTRUCTIONS } : {}),
        })
      case "ping":
        return reply(m.id, {})
      case "tools/list":
        // outside a session that has them (an agent whose MCP config is global), there are no tools.
        return reply(m.id, { tools: opts.parentId ? MCP_TOOLS : [] })
      case "tools/call": {
        const name = String(m.params?.name ?? "")
        try {
          if (!opts.parentId)
            throw new ArcoError(
              "not_in_session",
              "arco's sub-agent tools work in agents that arco started (arco new, or the dashboard); this one wasn't.",
            )
          const text = await callTool(opts.request, opts.parentId, name, m.params?.arguments)
          return reply(m.id, { content: [{ type: "text", text }], isError: false })
        } catch (e) {
          const err = e as ArcoError
          let text = err?.message ?? String(e)
          if (err?.reason === "unknown_method")
            text =
              "The running arco daemon is older than these tools; the user needs to run `arco daemon stop` (that stops running agents) so the next arco command starts the new one."
          return reply(m.id, {
            content: [{ type: "text", text: `${text}${err?.next ? `\n(next: ${err.next})` : ""}` }],
            isError: true,
          })
        }
      }
      case "resources/list":
        return reply(m.id, { resources: [] })
      case "prompts/list":
        return reply(m.id, { prompts: [] })
      default:
        return fail(m.id, -32601, `Method not found: ${m.method}`)
    }
  }

  const decoder = new TextDecoder()
  let buf = ""
  const pending = new Set<Promise<void>>()
  const take = (line: string) => {
    const t = line.trim()
    if (!t) return
    let msg: unknown
    try {
      msg = JSON.parse(t)
    } catch {
      return fail(null, -32700, "Parse error")
    }
    for (const m of Array.isArray(msg) ? msg : [msg]) {
      const p = handle(m as RpcMessage).catch((e) =>
        fail((m as RpcMessage)?.id ?? null, -32603, String(e?.message ?? e)),
      )
      pending.add(p)
      void p.finally(() => pending.delete(p))
    }
  }
  const reader = opts.input.getReader()
  while (true) {
    const { value: chunk, done } = await reader.read()
    if (done) break
    buf += decoder.decode(chunk, { stream: true })
    let nl: number
    while ((nl = buf.indexOf("\n")) >= 0) {
      take(buf.slice(0, nl))
      buf = buf.slice(nl + 1)
    }
  }
  take(buf)
  await Promise.allSettled([...pending])
}
