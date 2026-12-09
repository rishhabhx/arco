/** commands for sub-agents, and the arco tools agents get over MCP. */
import { ArcoClient } from "@arco/core/client"
import { ArcoError } from "@arco/core/protocol"
import type { SessionInfo } from "@arco/core/types"
import {
  formatPull,
  formatReport,
  formatStarted,
  formatWait,
  type ChildReport,
  type PullResult,
  type WaitResult,
} from "@arco/core/coordination/subagents"
import { serveMcp, type Requester } from "@arco/core/agents/mcp"
import { flagText, flagAgent, flagTaskType, out } from "./shared.ts"
import type { Ctx, OfflineCtx, CommandModule } from "./shared.ts"

/** what each state of arco's entry in an agent's config means. */
const OUTSIDE_WORDS: Record<string, string> = {
  installed: "✓ added",
  stale: "runs another arco (arco mcp install)",
  missing: "not added",
  invalid: "✗",
}

/** arco mcp install|status|uninstall: arco in the config of agents it didn't start. */
async function outsideCommand(sub: string, { flags, json }: OfflineCtx): Promise<number> {
  const c = await ArcoClient.connect({ client: "cli" })
  try {
    const agent = flagAgent(flags, "agent", "a") ?? null
    const rows: any[] = await c.request(`outside.${sub}` as "outside.status", { agent })
    out(json, { server: "arcocode", entries: rows }, () => {
      if (!rows.length) return "No agents to add arco to."
      const lines = rows.map(
        (r) =>
          `${r.agent}${r.account ? ` (${r.account})` : ""}: ${OUTSIDE_WORDS[r.state] ?? r.state}${r.error ? ` ${r.error}` : ""}${r.changed ? " (changed)" : ""}\n  ${r.file}`,
      )
      if (sub === "install" && rows.some((r) => r.changed))
        lines.push(
          "",
          "Start a new session of the agent: its arcocode tools run arco (ask it for an overview of what arco is doing).",
        )
      return lines.join("\n")
    })
    return rows.some((r) => r.state === "invalid") ? 1 : 0
  } finally {
    c.close()
  }
}

/** arco mcp */
async function mcpCommand(ctx: OfflineCtx): Promise<number> {
  const sub = ctx.rest[0]
  if (sub) {
    if (!["install", "status", "uninstall"].includes(sub))
      throw new ArcoError("unknown_command", `Unknown command arco mcp ${sub}.`, "arco mcp status")
    return outsideCommand(sub, ctx)
  }
  // --outside: run by an agent arco didn't start, which has arco in its own config; it may start the daemon.
  const outside = Boolean(ctx.flags.outside)
  let client: ArcoClient | null = null
  const request: Requester = async (method, ...params) => {
    if (!client) {
      client = await ArcoClient.connect({ autostart: outside, client: "mcp" })
      client.onClose = () => (client = null)
    }
    return client.request(method, ...params)
  }
  // ARCO_TOOLS=0: an agent whose MCP servers are global (agy, grok) runs this in sessions without the tools. the
  // outside server only needs to know it runs in an arco session at all.
  const parentId = outside
    ? process.env.ARCO_SESSION_ID || null
    : process.env.ARCO_TOOLS === "0"
      ? null
      : process.env.ARCO_SESSION_ID || null
  // ARCO_MCP_TOOLS: which tools (agent: the arco agent's, for running arco; chat: a chat's own), else the sub-agent ones.
  const tools = process.env.ARCO_MCP_TOOLS || "subagents"
  await serveMcp({
    parentId,
    request,
    tools,
    outside,
    input: Bun.stdin.stream(),
    write: (line) => void process.stdout.write(line),
  })
  ;(client as ArcoClient | null)?.close()
  return 0
}

/** arco spawn */
async function spawnCommand({ c, rest, flags, json }: Ctx): Promise<number> {
  const parentId = flagText(flags, "parent") ?? process.env.ARCO_SESSION_ID
  if (!parentId)
    throw new ArcoError(
      "missing_argument",
      "Whose sub-agent? Run this inside an arco session, or pass --parent <id>.",
      "arco ls",
    )
  const task = rest.join(" ").trim()
  if (!task) throw new ArcoError("missing_argument", 'What should it do? arco spawn "<task>"')
  const list: SessionInfo[] = await c.request("subagent.start", {
    parentId,
    tasks: [
      {
        task,
        role: flags.build ? "build" : "research",
        title: flagText(flags, "title", "t"),
        type: flagTaskType(flags),
        agent: flagAgent(flags, "agent", "a"),
        account: flagText(flags, "account"),
        model: flagText(flags, "model", "m"),
        effort: flagText(flags, "effort"),
      },
    ],
  })
  const started = formatStarted(list).split("\n\n")[0]
  out(json, { sessions: list }, () => `${started}\n  wait for it: arco wait ${list.map((x) => x.id).join(" ")}`)
  return 0
}

/** arco wait */
async function waitCommand({ c, rest, flags, json }: Ctx): Promise<number> {
  let parent = flagText(flags, "parent") ?? process.env.ARCO_SESSION_ID
  // outside a session, the ids say whose sub-agents these are.
  if (!parent && rest[0]) parent = (await c.request("session.get", { id: rest[0] })).parentId ?? undefined
  if (!parent)
    throw new ArcoError(
      "missing_argument",
      "Whose sub-agents? Run this inside an arco session, or pass ids or --parent <id>.",
      "arco ls",
    )
  const timeout = flags.timeout === undefined ? 600 : Number(flags.timeout)
  if (!Number.isFinite(timeout) || timeout <= 0)
    throw new ArcoError("invalid_arguments", "--timeout takes seconds, e.g. --timeout 300.")
  const w: WaitResult = await c.request("subagent.wait", {
    parentId: parent,
    ids: rest.length ? rest : undefined,
    any: Boolean(flags.any),
    timeoutMs: timeout * 1000,
  })
  out(json, w, () => formatWait(w, Infinity))
  return w.timedOut ? 1 : 0
}

/** arco result */
async function resultCommand({ c, rest, flags, json }: Ctx): Promise<number> {
  if (!rest[0]) throw new ArcoError("missing_argument", "Which sub-agent? Pass its id.", "arco ls")
  const r: ChildReport = await c.request("subagent.result", { id: rest[0], parentId: flagText(flags, "parent") })
  out(json, r, () => formatReport(r))
  return 0
}

/** arco pull */
async function pullCommand({ c, rest, flags, json }: Ctx): Promise<number> {
  if (!rest[0]) throw new ArcoError("missing_argument", "Which sub-agent? Pass its id.", "arco ls")
  const r: PullResult = await c.request("subagent.pull", { id: rest[0], parentId: flagText(flags, "parent") })
  out(json, r, () => formatPull(rest[0]!, r))
  return r.status === "conflicts" ? 1 : 0
}

export const commands: CommandModule["commands"] = {
  spawn: spawnCommand,
  wait: waitCommand,
  result: resultCommand,
  pull: pullCommand,
}
export const offline: CommandModule["offline"] = { mcp: mcpCommand }
