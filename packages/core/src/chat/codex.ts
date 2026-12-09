/**
 * Codex behind a chat, over its app-server (JSON-RPC a line each way): a thread for the conversation, a turn per
 * message with the model and effort chosen for it, items streamed as they happen, and every approval Codex would ask
 * for in its terminal asked of arco instead, so the user answers it in the chat.
 */
import { AcpConnection } from "../agents/acp.ts"
import { codexLimits } from "../accounts/probe.ts"
import { VERSION } from "../version.ts"
import {
  type ChatDriver,
  type DriverEvents,
  type DriverOptions,
  oneLine,
  outputTail,
  type TurnResult,
} from "./driver.ts"

export class CodexChat implements ChatDriver {
  readonly agent = "codex" as const
  resumed = false
  private c: AcpConnection | null = null
  private thread: string | null = null
  private turnId: string | null = null
  private ending: ((r: TurnResult) => void) | null = null

  constructor(
    private o: DriverOptions,
    private ev: DriverEvents,
  ) {}

  get alive() {
    return Boolean(this.c)
  }

  async start() {
    const o = this.o
    const c = new AcpConnection(
      ["codex", "app-server"],
      { cwd: o.cwd, env: o.env },
      {
        notify: (method, params) => this.onNotify(method, params),
        request: (method, params) => this.onRequest(method, params),
      },
    )
    this.c = c
    void c.exited.then((code) => {
      if (this.c !== c) return
      this.c = null
      if (this.ending) {
        const why = c.stderr.trim().split("\n").slice(-2).join(" ")
        this.ev.error(`Codex exited (${code})${why ? `: ${why}` : ""}`)
        this.end("failed")
      }
    })
    await c.request("initialize", { clientInfo: { name: "arco", title: "arco", version: VERSION }, capabilities: null })
    c.notify("initialized", undefined)
    const config: Record<string, unknown> = {}
    if (o.mcp) config.mcp_servers = { arco: { command: o.mcp.command, args: o.mcp.args, env: o.mcp.env } }
    const instructions = o.instructionsFile ? await Bun.file(o.instructionsFile).text() : null
    const common = {
      cwd: o.cwd,
      model: o.model,
      approvalPolicy: "on-request",
      sandbox: "workspace-write",
      config,
      ...(instructions ? { developerInstructions: instructions } : {}),
    }
    const r = o.resumeId
      ? await c.request("thread/resume", { threadId: o.resumeId, ...common })
      : await c.request("thread/start", common)
    this.resumed = Boolean(o.resumeId)
    this.thread = String(r?.thread?.id ?? o.resumeId ?? "")
    if (this.thread) this.ev.session(this.thread)
    if (typeof r?.model === "string") this.ev.model(r.model)
  }

  private end(how: string) {
    const e = this.ending
    this.ending = null
    this.turnId = null
    e?.({ end: how })
  }

  async turn(text: string, opts: { model: string | null; effort: string | null }): Promise<TurnResult> {
    if (!this.c || !this.thread) throw new Error("Codex isn't running")
    const done = new Promise<TurnResult>((resolve) => {
      this.ending = resolve
    })
    const r = await this.c.request("turn/start", {
      threadId: this.thread,
      input: [{ type: "text", text, text_elements: [] }],
      ...(opts.model ? { model: opts.model } : {}),
      ...(opts.effort ? { effort: opts.effort } : {}),
    })
    this.turnId = String(r?.turn?.id ?? "") || this.turnId
    return done
  }

  async interrupt() {
    if (!this.c || !this.thread || !this.turnId) return
    await this.c.request("turn/interrupt", { threadId: this.thread, turnId: this.turnId }).catch(() => {})
  }

  stop() {
    const c = this.c
    this.c = null
    c?.kill()
    if (this.ending) this.end("interrupted")
  }

  private item(item: any, done: boolean) {
    if (!item || typeof item !== "object") return
    const id = String(item.id ?? "")
    switch (item.type) {
      case "agentMessage":
        if (done) this.ev.message(id, String(item.text ?? ""))
        return
      case "reasoning": {
        const text = [...(item.summary ?? []), ...(item.content ?? [])].map(String).join("\n")
        if (text) this.ev.thinking(id, text, done)
        return
      }
      case "commandExecution": {
        const failed = done && typeof item.exitCode === "number" && item.exitCode !== 0
        this.ev.tool({
          id,
          name: "shell",
          title: oneLine(String(item.command ?? "")),
          status: !done
            ? "running"
            : failed || item.status === "failed" || item.status === "declined"
              ? "failed"
              : "done",
          output: done ? outputTail(item.aggregatedOutput) : null,
        })
        return
      }
      case "mcpToolCall":
        this.ev.tool({
          id,
          name: `${item.server}.${item.tool}`,
          title: oneLine(
            typeof item.arguments === "object" ? JSON.stringify(item.arguments) : String(item.arguments ?? ""),
          ),
          status: item.status === "failed" ? "failed" : done ? "done" : "running",
          output: done ? outputTail(item.result?.content ?? item.error?.message ?? null) : null,
        })
        return
      case "fileChange":
        this.ev.tool({
          id,
          name: "edit",
          title: oneLine((item.changes ?? []).map((c: any) => c.path).join(", ") || "files"),
          status: item.status === "failed" || item.status === "declined" ? "failed" : done ? "done" : "running",
        })
        return
      case "webSearch":
        this.ev.tool({
          id,
          name: "web search",
          title: oneLine(String(item.query ?? "")),
          status: done ? "done" : "running",
        })
        return
    }
  }

  private onNotify(method: string, p: any) {
    switch (method) {
      case "item/started":
        return this.item(p?.item, false)
      case "item/completed":
        return this.item(p?.item, true)
      case "item/agentMessage/delta":
        return this.ev.text(String(p?.itemId ?? ""), String(p?.delta ?? ""))
      case "item/reasoning/summaryTextDelta":
      case "item/reasoning/textDelta":
        return this.ev.thinking(String(p?.itemId ?? ""), String(p?.delta ?? ""), false)
      case "thread/tokenUsage/updated": {
        const t = p?.tokenUsage?.last ?? p?.tokenUsage?.total ?? null
        if (t)
          this.ev.usage({
            input: Number(t.inputTokens ?? 0),
            output: Number(t.outputTokens ?? 0) + Number(t.reasoningOutputTokens ?? 0),
            cached: typeof t.cachedInputTokens === "number" ? t.cachedInputTokens : null,
            costUSD: null,
          })
        return
      }
      case "account/rateLimits/updated": {
        const l = codexLimits(p?.rateLimits)
        if (l) this.ev.limits(l)
        return
      }
      case "error":
        if (!p?.willRetry) this.ev.error(String(p?.error?.message ?? "Codex reported an error"))
        return
      case "turn/completed": {
        const status = String(p?.turn?.status ?? "completed")
        if (status === "failed" && p?.turn?.error?.message) this.ev.error(String(p.turn.error.message))
        if (!this.turnId || String(p?.turn?.id ?? "") === this.turnId || !p?.turn?.id) this.end(status)
        return
      }
    }
  }

  /** Codex asks: a command, a file change, a tool. the user answers in the chat. */
  private async onRequest(method: string, p: any): Promise<any> {
    const ask = (tool: string, detail: string) =>
      this.ev.approve({ id: String(p?.itemId ?? p?.approvalId ?? `ask-${Date.now()}`), tool, detail, canAlways: true })
    switch (method) {
      case "item/commandExecution/requestApproval":
      case "execCommandApproval": {
        const a = await ask("shell", oneLine(String(p?.command ?? (p?.reason || "a command"))))
        return { decision: a.allow ? (a.always ? "acceptForSession" : "accept") : "decline" }
      }
      case "item/fileChange/requestApproval":
      case "applyPatchApproval": {
        const a = await ask(
          "edit",
          oneLine(String(p?.reason ?? (p?.grantRoot ? `write under ${p.grantRoot}` : "change files"))),
        )
        return { decision: a.allow ? (a.always ? "acceptForSession" : "accept") : "decline" }
      }
      case "mcpServer/elicitation/request": {
        const a = await ask(String(p?.serverName ?? "a tool"), oneLine(String(p?.message ?? "")))
        return { action: a.allow ? "accept" : "decline", content: a.allow ? {} : null, _meta: null }
      }
      case "item/tool/requestUserInput":
        return { answers: {} }
    }
    throw new Error(`arco doesn't answer ${method}`)
  }
}
