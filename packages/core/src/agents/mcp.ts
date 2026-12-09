/**
 * `arco mcp`: the arco tools, as a Model Context Protocol server on stdio (newline-delimited
 * JSON-RPC). arco gives it to every agent it starts, so Claude Code, Codex and OpenCode can start
 * sub-agents of any kind, wait for them, read what they found, and pull in what they built
 * (mcp/subagents.ts). the arco agent gets its own set, for running arco itself (mcp/agent.ts). a chat's agent also
 * gets the chat's own (mcp/chat.ts): reading the chat, across the agents it ran on. an agent arco didn't start, which
 * has it in its own config (agents/outside.ts), gets the arco agent's set too (`arco mcp --outside`).
 *
 * the parent is the session the agent runs in (ARCO_SESSION_ID); the work goes through the daemon,
 * so every sub-agent is a real session the user sees nested under its parent. nothing but protocol
 * messages is ever written to stdout.
 */
import { ArcoError } from "../protocol.ts"
import { VERSION } from "../version.ts"
import type { Method, ParamsArg, Result } from "../api.ts"
import { callTool, INSTRUCTIONS, MCP_TOOLS } from "./mcp/subagents.ts"
import {
  AGENT_MCP_INSTRUCTIONS,
  AGENT_TOOLS,
  callAgentTool,
  OUTSIDE_MCP_INSTRUCTIONS,
  outsideTools,
} from "./mcp/agent.ts"
import { CHAT_INSTRUCTIONS, CHAT_ONLY_INSTRUCTIONS, CHAT_TOOLS, callChatTool } from "./mcp/chat.ts"
import { callPrTool, prTools } from "./mcp/prs.ts"

export { callTool, MCP_TOOLS } from "./mcp/subagents.ts"
export { formatAccounts, untilText } from "./mcp/accounts.ts"

/** a daemon request, as ArcoClient.request makes it. */
export type Requester = <M extends Method>(method: M, ...params: ParamsArg<M>) => Promise<Result<M>>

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
  /**
   * which tools (ARCO_MCP_TOOLS, a list): "agent", the arco agent's, for running arco; "subagents" (the default), the
   * sub-agent tools every agent gets; "chat", a chat's own, besides those (alone: with move_conversation).
   */
  tools?: string
  /**
   * served for an agent arco didn't start (arco mcp --outside): the arco agent's tools, for running arco. inside an
   * arco session it lists none, as that session has arco's own server.
   */
  outside?: boolean
}) {
  if (opts.outside) return serveOutside(opts)
  const set = new Set((opts.tools || "subagents").split(",").map((s) => s.trim()))
  const agent = set.has("agent")
  const chat = set.has("chat")
  const subagents = !agent && (set.has("subagents") || !chat)
  // the pull request tools: the session's own, or (the arco agent's) any session's.
  const base: object[] = agent
    ? [...AGENT_TOOLS, ...prTools(true)]
    : subagents
      ? [...MCP_TOOLS, ...prTools(false)]
      : MCP_TOOLS.filter((t) => t.name === "move_conversation")
  const tools = chat ? [...base, ...CHAT_TOOLS] : base
  const instructions = agent ? AGENT_MCP_INSTRUCTIONS : subagents ? INSTRUCTIONS : CHAT_ONLY_INSTRUCTIONS
  const said = chat && (agent || subagents) ? `${instructions}\n\n${CHAT_INSTRUCTIONS}` : instructions
  const call: typeof callTool = async (request, parentId, name, args) =>
    (chat ? await callChatTool(request, parentId, name, args) : null) ??
    (agent || subagents ? await callPrTool(request, agent ? String(args?.id ?? "") : parentId, name, args) : null) ??
    (agent ? callAgentTool(request, parentId, name, args) : callTool(request, parentId, name, args))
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
          ...(opts.parentId ? { instructions: said } : {}),
        })
      case "ping":
        return reply(m.id, {})
      case "tools/list":
        // outside a session that has them (an agent whose MCP config is global), there are no tools.
        return reply(m.id, { tools: opts.parentId ? tools : [] })
      case "tools/call": {
        const name = String(m.params?.name ?? "")
        try {
          if (!opts.parentId)
            throw new ArcoError(
              "not_in_session",
              "arco's sub-agent tools work in agents that arco started (arco new, or the dashboard); this one wasn't.",
            )
          const text = await call(opts.request, opts.parentId, name, m.params?.arguments)
          return reply(m.id, { content: [{ type: "text", text }], isError: false })
        } catch (e) {
          return reply(m.id, { content: [{ type: "text", text: toolError(e) }], isError: true })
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

  await readLines(opts.input, (m) => handle(m), fail)
}

/** a tool's failure, as the agent reads it: what went wrong, and the next command when there is one. */
function toolError(e: unknown): string {
  const err = e as ArcoError
  let text = err?.message ?? String(e)
  if (err?.reason === "unknown_method")
    text =
      "The running arco daemon is older than these tools; the user needs to run `arco daemon stop` (that stops running agents) so the next arco command starts the new one."
  return `${text}${err?.next ? `\n(next: ${err.next})` : ""}`
}

/** read newline-delimited JSON-RPC from input, answering each message concurrently, until input ends. */
async function readLines(
  input: ReadableStream<Uint8Array>,
  handle: (m: RpcMessage) => Promise<unknown>,
  fail: (id: RpcMessage["id"], code: number, message: string) => void,
) {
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
      const p = handle(m as RpcMessage).then(
        () => {},
        (e) => fail((m as RpcMessage)?.id ?? null, -32603, String(e?.message ?? e)),
      )
      pending.add(p)
      void p.finally(() => pending.delete(p))
    }
  }
  const reader = input.getReader()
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

/** the server an agent arco didn't start runs: the arco agent's tools, with no session of its own behind them. */
async function serveOutside(opts: {
  parentId: string | null
  request: Requester
  input: ReadableStream<Uint8Array>
  write: (line: string) => void
}) {
  // inside an arco session: that session's own arco server has the tools.
  const inSession = Boolean(opts.parentId)
  const tools = inSession ? [] : [...outsideTools(), ...prTools(true)]
  const send = (msg: unknown) => opts.write(JSON.stringify(msg) + "\n")
  const reply = (id: RpcMessage["id"], result: unknown) => send({ jsonrpc: "2.0", id, result })
  const fail = (id: RpcMessage["id"], code: number, message: string) =>
    send({ jsonrpc: "2.0", id, error: { code, message } })
  const handle = async (m: RpcMessage) => {
    if (!m || typeof m !== "object" || typeof m.method !== "string") return
    if (m.id === undefined || m.id === null) return
    switch (m.method) {
      case "initialize":
        return reply(m.id, {
          protocolVersion: typeof m.params?.protocolVersion === "string" ? m.params.protocolVersion : "2025-06-18",
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "arcocode", version: VERSION },
          ...(inSession ? {} : { instructions: OUTSIDE_MCP_INSTRUCTIONS }),
        })
      case "ping":
        return reply(m.id, {})
      case "tools/list":
        return reply(m.id, { tools })
      case "tools/call": {
        const name = String(m.params?.name ?? "")
        try {
          if (inSession)
            throw new ArcoError("in_session", "This agent runs in an arco session: its arco server has the tools.")
          if (!tools.some((t) => (t as { name: string }).name === name))
            throw new ArcoError("unknown_tool", `No tool ${name}.`)
          const args = m.params?.arguments
          const text =
            (await callPrTool(opts.request, String(args?.id ?? ""), name, args)) ??
            (await callAgentTool(opts.request, null, name, args))
          return reply(m.id, { content: [{ type: "text", text }], isError: false })
        } catch (e) {
          return reply(m.id, { content: [{ type: "text", text: toolError(e) }], isError: true })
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
  await readLines(opts.input, handle, fail)
}
