/**
 * Claude Code behind a chat, over stream-json: one process for the conversation, a user message a turn, replies
 * streamed as they're written (--include-partial-messages), and every permission Claude Code would ask for in its
 * terminal asked of arco instead (--permission-prompt-tool stdio), so the user answers it in the chat.
 */
import { ClaudeStream, STREAM_JSON } from "../agents/claude-stream.ts"
import { claudeLimits } from "../accounts/probe.ts"
import {
  type ChatDriver,
  type DriverEvents,
  type DriverOptions,
  inputLine,
  outputTail,
  type TurnResult,
} from "./driver.ts"

export class ClaudeChat implements ChatDriver {
  readonly agent = "claude" as const
  resumed = false
  private c: ClaudeStream | null = null
  private model: string | null
  /** the turn under way: resolves when its result comes. */
  private ending: ((r: TurnResult) => void) | null = null
  /** the API message being streamed, and its text blocks by index. */
  private streaming: { msg: string; blocks: Map<number, { key: string; kind: "text" | "thinking" }> } | null = null
  /** each message's text blocks finished so far, to name the next one as the stream did. */
  private finished = new Map<string, { text: number; thinking: number }>()

  constructor(
    private o: DriverOptions,
    private ev: DriverEvents,
  ) {
    this.model = o.model
  }

  get alive() {
    return Boolean(this.c)
  }

  async start() {
    const o = this.o
    const args = [...STREAM_JSON, "--include-partial-messages", "--permission-prompt-tool", "stdio"]
    if (o.model) args.push("--model", o.model)
    if (o.effort) args.push("--effort", o.effort)
    if (o.resumeId) args.push("--resume", o.resumeId)
    if (o.instructionsFile) args.push("--append-system-prompt-file", o.instructionsFile)
    // "hi" costs about 14k tokens instead of 43k: Claude Code's coding tools are about 18k of them, the user's plugins
    // and skills most of the rest.
    if (o.lean)
      args.push("--strict-mcp-config", "--setting-sources", "project,local", "--tools", "Read,Grep,Glob,Edit,Write")
    if (o.mcp) {
      args.push(
        "--mcp-config",
        JSON.stringify({
          mcpServers: { arco: { type: "stdio", command: o.mcp.command, args: o.mcp.args, env: o.mcp.env } },
        }),
      )
      const allow = o.mcp.allow ? o.mcp.allow.map((t) => `mcp__arco__${t}`) : ["mcp__arco"]
      if (allow.length) args.push("--allowedTools", allow.join(","))
    }
    const c = new ClaudeStream(args, { cwd: o.cwd, env: o.env })
    this.c = c
    c.onControl = (req) => this.control(req)
    c.on((m) => this.onMessage(m))
    void c.exited.then((code) => {
      if (this.c !== c) return
      this.c = null
      const why = c.stderr.trim().split("\n").slice(-2).join(" ")
      if (this.ending) {
        this.ev.error(`Claude Code exited (${code})${why ? `: ${why}` : ""}`)
        this.end("failed")
      }
    })
    // it answers once it's ready: the account it runs on, and its models. a conversation it can't find ends it first
    // ("No conversation found with session ID"), which this throws.
    await c.control({ subtype: "initialize" }, 60_000)
    this.resumed = Boolean(o.resumeId)
  }

  private end(how: string) {
    const e = this.ending
    this.ending = null
    this.streaming = null
    e?.({ end: how })
  }

  async turn(text: string, opts: { model: string | null; effort: string | null }): Promise<TurnResult> {
    if (!this.c) throw new Error("Claude Code isn't running")
    if (opts.model !== this.model) {
      await this.c.control({ subtype: "set_model", model: opts.model ?? "default" })
      this.model = opts.model
    }
    const done = new Promise<TurnResult>((resolve) => {
      this.ending = resolve
    })
    this.c.say(text)
    return done
  }

  async interrupt() {
    await this.c?.control({ subtype: "interrupt" }, 10_000).catch(() => {})
  }

  stop() {
    const c = this.c
    this.c = null
    if (!c) return
    c.close()
    setTimeout(() => c.kill(), 3000)
    if (this.ending) this.end("interrupted")
  }

  /** Claude Code asks whether a tool may run: the user answers in the chat. */
  private async control(req: any) {
    if (req?.subtype !== "can_use_tool") throw new Error(`arco doesn't answer ${req?.subtype}`)
    const name = String(req.tool_name ?? "a tool")
    const answer = await this.ev.approve({
      id: String(req.tool_use_id ?? `ask-${Date.now()}`),
      tool: name,
      detail: inputLine(name, req.input),
      canAlways: true,
    })
    if (!answer.allow)
      return { behavior: "deny", message: "The user said no to this. Don't try it another way unasked." }
    return {
      behavior: "allow",
      updatedInput: req.input ?? {},
      ...(answer.always
        ? {
            updatedPermissions: [
              { type: "addRules", rules: [{ toolName: name }], behavior: "allow", destination: "session" },
            ],
          }
        : {}),
    }
  }

  private nameOf(msg: string, kind: "text" | "thinking"): string {
    const f = this.finished.get(msg) ?? { text: 0, thinking: 0 }
    return `${msg}:${kind}${f[kind]}`
  }

  private onMessage(m: any) {
    switch (m?.type) {
      case "system":
        if (m.subtype === "init") {
          if (typeof m.session_id === "string") this.ev.session(m.session_id)
          if (typeof m.model === "string") this.ev.model(m.model)
        }
        return
      case "stream_event":
        return this.onStream(m.event)
      case "assistant": {
        const msg = String(m.message?.id ?? "msg")
        for (const b of m.message?.content ?? []) {
          if (b?.type === "text" || b?.type === "thinking") {
            const kind = b.type as "text" | "thinking"
            const key = this.nameOf(msg, kind)
            const f = this.finished.get(msg) ?? { text: 0, thinking: 0 }
            f[kind]++
            this.finished.set(msg, f)
            if (kind === "text") this.ev.message(key, String(b.text ?? ""))
            else this.ev.thinking(key, String(b.thinking ?? ""), true)
          } else if (b?.type === "tool_use") {
            this.ev.tool({
              id: String(b.id),
              name: String(b.name),
              title: inputLine(String(b.name), b.input),
              status: "running",
            })
          }
        }
        return
      }
      case "user":
        for (const b of m.message?.content ?? [])
          if (b?.type === "tool_result")
            this.ev.tool({
              id: String(b.tool_use_id),
              name: "",
              title: "",
              status: b.is_error ? "failed" : "done",
              output: outputTail(b.content),
            })
        return
      case "rate_limit_event": {
        const l = claudeLimits(m.rate_limit_info?.rate_limits ?? m.rate_limits)
        if (l) this.ev.limits(l)
        return
      }
      case "result": {
        const u = m.usage ?? {}
        this.ev.usage({
          input:
            Number(u.input_tokens ?? 0) +
            Number(u.cache_read_input_tokens ?? 0) +
            Number(u.cache_creation_input_tokens ?? 0),
          output: Number(u.output_tokens ?? 0),
          cached: Number(u.cache_read_input_tokens ?? 0),
          costUSD: typeof m.total_cost_usd === "number" ? m.total_cost_usd : null,
        })
        if (m.is_error && typeof m.result === "string" && m.result) this.ev.error(m.result)
        this.end(
          m.subtype === "success" ? "completed" : m.subtype === "error_during_execution" ? "interrupted" : "failed",
        )
        return
      }
    }
  }

  /** the reply as it's written: text and thinking deltas, keyed as the finished blocks will be. */
  private onStream(e: any) {
    if (!e) return
    if (e.type === "message_start") {
      this.streaming = { msg: String(e.message?.id ?? "msg"), blocks: new Map() }
      return
    }
    const s = this.streaming
    if (!s) return
    if (e.type === "content_block_start") {
      const kind = e.content_block?.type
      if (kind !== "text" && kind !== "thinking") return
      // the n-th block of its kind in this message: the n-th the finished message will have.
      const n = [...s.blocks.values()].filter((b) => b.kind === kind).length
      const f = this.finished.get(s.msg) ?? { text: 0, thinking: 0 }
      s.blocks.set(Number(e.index), { key: `${s.msg}:${kind}${f[kind as "text" | "thinking"] + n}`, kind })
      return
    }
    if (e.type === "content_block_delta") {
      const b = s.blocks.get(Number(e.index))
      if (!b) return
      if (e.delta?.type === "text_delta") this.ev.text(b.key, String(e.delta.text ?? ""))
      else if (e.delta?.type === "thinking_delta") this.ev.thinking(b.key, String(e.delta.thinking ?? ""), false)
    }
  }
}
