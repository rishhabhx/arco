/**
 * an agent behind a chat over the Agent Client Protocol (OpenCode, Antigravity, Grok Build, fx, or any agent with an
 * [acp.commands] entry): a session for the conversation, a prompt per turn, its updates as they come, and its
 * permission requests asked of arco, so the user answers them in the chat.
 */
import { ACP_PROTOCOL_VERSION, AcpConnection, AcpError, DEFAULT_ACP_COMMANDS } from "../agents/acp.ts"
import { loadUserConfig } from "../platform/config.ts"
import { VERSION } from "../version.ts"
import {
  type ChatDriver,
  type DriverEvents,
  type DriverOptions,
  oneLine,
  outputTail,
  type TurnResult,
} from "./driver.ts"

/** the command an agent speaks ACP with, if it has one. */
export function acpCommand(agent: string): string[] | null {
  return loadUserConfig().acp?.commands?.[agent] ?? DEFAULT_ACP_COMMANDS[agent] ?? null
}

/** the agents a chat can run on: Claude Code and Codex in their own protocols, the rest over ACP. */
export function chatCapable(agent: string): boolean {
  return agent === "claude" || agent === "codex" || (agent !== "shell" && Boolean(acpCommand(agent)))
}

export class AcpChat implements ChatDriver {
  resumed = false
  /** loading a conversation: the agent replays it as updates, which the chat already has. */
  private loading = false
  private c: AcpConnection | null = null
  private session: string | null = null
  private model: string | null = null
  /** the reply being written: chunks continue it until a tool call or the turn's end. */
  private reply: { id: string; text: string } | null = null
  private thought: { id: string; text: string } | null = null
  private seq = 0
  private tools = new Map<string, { name: string; title: string }>()

  constructor(
    private o: DriverOptions,
    private ev: DriverEvents,
  ) {}

  get agent() {
    return this.o.agent
  }

  get alive() {
    return Boolean(this.c)
  }

  async start() {
    const o = this.o
    const argv = acpCommand(o.agent)
    if (!argv) throw new Error(`${o.agent} has no ACP command; set one in [acp.commands] in config.toml`)
    const c = new AcpConnection(
      argv,
      { cwd: o.cwd, env: o.env },
      {
        notify: (method, params) => this.onNotify(method, params),
        request: (method, params) => this.onRequest(method, params),
      },
    )
    this.c = c
    void c.exited.then(() => {
      if (this.c === c) this.c = null
    })
    const init = await c.request("initialize", {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "arco", version: VERSION },
    })
    const mcpServers = o.mcp
      ? [
          {
            name: "arco",
            command: o.mcp.command,
            args: o.mcp.args,
            env: Object.entries(o.mcp.env).map(([name, value]) => ({ name, value })),
          },
        ]
      : []
    if (o.resumeId && init?.agentCapabilities?.loadSession) {
      this.loading = true
      try {
        await c.request("session/load", { sessionId: o.resumeId, cwd: o.cwd, mcpServers })
      } finally {
        this.loading = false
      }
      this.session = o.resumeId
      this.resumed = true
    } else {
      const r = await c.request("session/new", { cwd: o.cwd, mcpServers })
      this.session = String(r?.sessionId ?? "")
    }
    if (this.session) this.ev.session(this.session)
    if (o.model) await this.setModel(o.model)
  }

  private async setModel(model: string) {
    if (!this.c || !this.session || model === this.model) return
    try {
      await this.c.request("session/set_model", { sessionId: this.session, modelId: model })
      this.model = model
      this.ev.model(model)
    } catch (e) {
      if (!(e instanceof AcpError && e.code === -32601)) throw e
      this.ev.error(`${this.o.agent} doesn't let arco choose its model; it runs its own default.`)
      this.model = model
    }
  }

  async turn(text: string, opts: { model: string | null; effort: string | null }): Promise<TurnResult> {
    if (!this.c || !this.session) throw new Error(`${this.o.agent} isn't running`)
    if (opts.model) await this.setModel(opts.model)
    // the agent's own instructions go with the first prompt: ACP has nowhere else for them.
    let prompt = text
    if (this.o.instructionsFile && this.seq === 0) {
      prompt = `${await Bun.file(this.o.instructionsFile).text()}\n\n---\n\n${text}`
    }
    this.seq++
    try {
      const r = await this.c.request("session/prompt", {
        sessionId: this.session,
        prompt: [{ type: "text", text: prompt }],
      })
      this.flush()
      const reason = String(r?.stopReason ?? "end_turn")
      return { end: reason === "cancelled" ? "interrupted" : reason === "refusal" ? "failed" : "completed" }
    } catch (e) {
      this.flush()
      this.ev.error((e as Error).message)
      return { end: "failed" }
    }
  }

  async interrupt() {
    if (this.c && this.session) this.c.notify("session/cancel", { sessionId: this.session })
  }

  stop() {
    const c = this.c
    this.c = null
    c?.kill()
  }

  /** the reply and thinking written so far end here (a tool call, or the turn's end). */
  private flush() {
    if (this.reply) this.ev.message(this.reply.id, this.reply.text)
    if (this.thought) this.ev.thinking(this.thought.id, this.thought.text, true)
    this.reply = null
    this.thought = null
  }

  private onNotify(method: string, p: any) {
    if (method !== "session/update" || this.loading) return
    const u = p?.update ?? {}
    const text = u.content?.type === "text" ? String(u.content.text ?? "") : ""
    switch (u.sessionUpdate) {
      case "agent_message_chunk": {
        if (!text) return
        this.reply ??= { id: `r${this.seq}-${Date.now()}`, text: "" }
        this.reply.text += text
        this.ev.text(this.reply.id, text)
        return
      }
      case "agent_thought_chunk": {
        if (!text) return
        this.thought ??= { id: `t${this.seq}-${Date.now()}`, text: "" }
        this.thought.text += text
        this.ev.thinking(this.thought.id, text, false)
        return
      }
      case "tool_call": {
        this.flush()
        const id = String(u.toolCallId ?? `tool-${Date.now()}`)
        const t = { name: String(u.kind ?? "tool"), title: oneLine(String(u.title ?? u.kind ?? "a tool")) }
        this.tools.set(id, t)
        this.ev.tool({
          id,
          ...t,
          status: u.status === "completed" ? "done" : u.status === "failed" ? "failed" : "running",
        })
        return
      }
      case "tool_call_update": {
        const id = String(u.toolCallId ?? "")
        const t = this.tools.get(id) ?? { name: "tool", title: oneLine(String(u.title ?? "a tool")) }
        if (u.title) t.title = oneLine(String(u.title))
        if (u.status !== "completed" && u.status !== "failed") return
        const out = Array.isArray(u.content)
          ? outputTail(u.content.map((c: any) => c?.content?.text ?? c?.text ?? "").join("\n"))
          : outputTail(u.rawOutput ?? null)
        this.ev.tool({ id, ...t, status: u.status === "failed" ? "failed" : "done", output: out })
        return
      }
    }
  }

  private async onRequest(method: string, p: any): Promise<any> {
    if (method !== "session/request_permission") throw new AcpError(`arco doesn't provide ${method}`, -32601)
    const options: { optionId: string; name: string; kind: string }[] = p?.options ?? []
    const title = oneLine(String(p?.toolCall?.title ?? p?.toolCall?.kind ?? "an action"))
    const always = options.find((o) => o.kind === "allow_always")
    const a = await this.ev.approve({
      id: String(p?.toolCall?.toolCallId ?? `ask-${Date.now()}`),
      tool: String(p?.toolCall?.kind ?? "tool"),
      detail: title,
      canAlways: Boolean(always),
    })
    const pick = a.allow
      ? ((a.always ? always : null) ??
        options.find((o) => o.kind === "allow_once") ??
        options.find((o) => o.kind?.startsWith("allow")))
      : (options.find((o) => o.kind === "reject_once") ?? options.find((o) => o.kind?.startsWith("reject")))
    return pick ? { outcome: { outcome: "selected", optionId: pick.optionId } } : { outcome: { outcome: "cancelled" } }
  }
}
