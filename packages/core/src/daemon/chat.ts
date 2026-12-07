/**
 * a chat session: one whose agent runs behind arco's own chat instead of its terminal UI (meta.transport "chat"). the
 * engine keeps the conversation (chat/log.ts) and runs one turn at a time on the agent, account, model and effort
 * chosen for the next turn. when those change, the conversation goes on: the same agent and account keep their own
 * conversation (another model is set for the turn), and another agent or account is given the conversation so far
 * (chat/context.ts). the session's status follows: working during a turn, waiting between, needing the user while an
 * approval is asked.
 */
import path from "node:path"
import { mkdirSync, writeFileSync } from "node:fs"
import type { Daemon } from "../daemon.ts"
import { ArcoError } from "../protocol.ts"
import { adapterFor } from "../agents/adapters.ts"
import { accountEnv, providerForAgent, resolveAccount } from "../accounts/accounts.ts"
import { gatewayEnv } from "../accounts/gateways.ts"
import { cleanInheritedEnv, paths, socketPath } from "../platform/paths.ts"
import { AGENT_INSTRUCTIONS } from "../coordination/orchestrator.ts"
import type { AgentKind } from "../types.ts"
import type { ChatDriver, DriverEvents, DriverOptions } from "../chat/driver.ts"
import { ClaudeChat } from "../chat/claude.ts"
import { CodexChat } from "../chat/codex.ts"
import { AcpChat, chatCapable } from "../chat/acp.ts"
import { takeoverPrompt } from "../chat/context.ts"
import { chatFile, readChat, writeChatItem } from "../chat/log.ts"
import type { ChatItem, ChatTarget } from "../chat/types.ts"
import type { Runtime } from "./shared.ts"
import { mcpFor } from "./subagents.ts"

const str = (v: unknown) => (typeof v === "string" && v ? v : null)

export { chatCapable }

interface Queued {
  text: string
  /** the user's message in the chat, when the user typed it: what came before it is what a new agent is given. */
  item: string | null
}

export class ChatEngine {
  items: ChatItem[]
  private at = new Map<string, number>()
  private file: string
  private driver: ChatDriver | null = null
  /** what the running agent was started on: another agent, account or (Claude Code's) effort needs a new one. */
  private on: { agent: AgentKind; accountId: string | null; effort: string | null } | null = null
  private queue: Queued[] = []
  private busy = false
  private asks = new Map<string, (a: { allow: boolean; always: boolean }) => void>()
  private turn: {
    usage: { input: number; output: number; cached: number | null; costUSD: number | null } | null
    model: string | null
  } = {
    usage: null,
    model: null,
  }
  private seq = 0
  /** stopped (by the user, or the daemon going): the turn under way ends without saying so in the status. */
  private stopped = false

  constructor(
    private d: Daemon,
    private rt: Runtime,
  ) {
    this.file = chatFile(rt.info.id)
    this.items = readChat(this.file)
    this.items.forEach((it, i) => {
      this.at.set(it.id, i)
      // as far as it got when the daemon stopped; an approval asked then went with its turn.
      if ((it.kind === "assistant" || it.kind === "thinking") && it.streaming) it.streaming = false
      if (it.kind === "approval" && it.status === "pending") it.status = "denied"
    })
  }

  /** what the next turn runs on. */
  get target(): ChatTarget {
    const i = this.rt.info
    return { agent: i.agent, accountId: i.accountId, model: str(i.meta.model), effort: str(i.meta.effort) }
  }

  get running() {
    return this.busy
  }

  private nextId(prefix: string) {
    return `${prefix}${Date.now().toString(36)}${(this.seq++).toString(36)}`
  }

  private get(id: string): ChatItem | undefined {
    const i = this.at.get(id)
    return i === undefined ? undefined : this.items[i]
  }

  /** an item said: kept, written once it's finished, and sent to the clients. */
  put(item: ChatItem) {
    const i = this.at.get(item.id)
    if (i === undefined) {
      this.at.set(item.id, this.items.length)
      this.items.push(item)
    } else this.items[i] = item
    if (!("streaming" in item && item.streaming)) writeChatItem(this.file, item)
    this.d.emit("chat.item", { id: this.rt.info.id, item })
  }

  notice(text: string, tone: "info" | "switch" | "error" | "session" = "info", session: string | null = null) {
    this.put({ kind: "notice", id: this.nextId("n"), at: Date.now(), tone, text, session })
  }

  /**
   * a message for the agent: typed by the user, or arco's own (news of the sessions the arco agent started), shown
   * in the chat as `shown`. turns run one at a time, in order.
   */
  send(text: string, from: { user: true } | { user: false; shown: string } = { user: true }) {
    const t = text.trim()
    if (!t) throw new ArcoError("missing_argument", "Say something.")
    this.stopped = false
    let item: string | null = null
    if (from.user) {
      item = this.nextId("u")
      this.put({ kind: "user", id: item, at: Date.now(), text: t })
    } else this.notice(from.shown, "info")
    this.queue.push({ text: t, item })
    void this.pump()
  }

  private async pump() {
    if (this.busy) return
    this.busy = true
    try {
      while (this.queue.length && !this.d.stopping && !this.stopped) await this.runTurn(this.queue.shift()!)
    } finally {
      this.busy = false
    }
  }

  /** the next turn's agent, account, model or effort; said in the chat where it changes. */
  retarget(p: { agent?: AgentKind | null; accountId?: string | null; model?: string | null; effort?: string | null }) {
    const cur = this.target
    const agent = p.agent ?? cur.agent
    if (!chatCapable(agent))
      throw new ArcoError(
        "unsupported",
        `${adapterFor(agent).label} can't run in arco's chat: it needs an ACP command ([acp.commands] in config.toml).`,
      )
    const agentChanged = agent !== cur.agent
    // another agent runs on its own account: the one asked for, or its default.
    const asked = p.accountId !== undefined ? p.accountId : agentChanged ? null : cur.accountId
    const account = providerForAgent(agent) ? resolveAccount(this.d.store, agent, asked ?? null) : null
    const accountId = account?.id ?? null
    const model = p.model !== undefined ? p.model || null : agentChanged ? null : cur.model
    const effort = p.effort !== undefined ? p.effort || null : agentChanged ? null : cur.effort
    if (agent === cur.agent && accountId === cur.accountId && model === cur.model && effort === cur.effort)
      return this.target
    const meta = { ...this.rt.info.meta }
    if (model) meta.model = model
    else delete meta.model
    if (effort) meta.effort = effort
    else delete meta.effort
    this.d.patch(this.rt, { agent, accountId, meta }, "chat_switched")
    this.notice(
      `now on ${adapterFor(agent).label} · ${model ?? "its default model"}${effort ? ` · effort ${effort}` : ""}${accountId ? ` · ${accountId}` : ""}`,
      "switch",
    )
    return this.target
  }

  /** the user's answer to what the agent asked. */
  answer(itemId: string, allow: boolean, always = false) {
    const resolve = this.asks.get(itemId)
    if (!resolve) throw new ArcoError("not_found", "That question was already answered, or its turn is over.")
    this.asks.delete(itemId)
    resolve({ allow, always })
  }

  async interrupt() {
    for (const id of [...this.asks.keys()]) this.answer(id, false)
    this.queue = []
    await this.driver?.interrupt()
  }

  /** the agent stops; the chat stays, and its next message starts the agent again where it was. */
  stop() {
    this.stopped = true
    this.queue = []
    for (const id of [...this.asks.keys()]) this.answer(id, false)
    this.driver?.stop()
    this.driver = null
    this.on = null
  }

  private makeDriver(t: ChatTarget, resumeId: string | null): ChatDriver {
    const i = this.rt.info
    const account = t.accountId ? this.d.store.getAccount(t.accountId) : null
    let viaGateway: Record<string, string> = {}
    if (account?.gateway) {
      const key = this.d.gatewayKeys.get(account.id)
      if (!key) throw new ArcoError("missing_key", `${account.id} has no key: arco account key ${account.id}`)
      viaGateway = gatewayEnv(account, key)
    }
    const env = {
      ...cleanInheritedEnv(process.env),
      ...accountEnv(account),
      ...viaGateway,
      ARCO_SESSION_ID: i.id,
      ARCO_SOCKET: socketPath(),
      ARCO_HOME: paths.home,
    }
    const tools = mcpFor(i)
    const opts: DriverOptions = {
      agent: t.agent,
      cwd: i.worktreePath,
      env,
      model: t.model,
      effort: t.effort,
      resumeId,
      instructionsFile: i.meta.orchestrator === true ? this.instructions() : null,
      lean: i.meta.orchestrator === true,
      mcp: tools ? { command: tools.argv[0]!, args: tools.argv.slice(1), env: tools.env, allow: tools.allow } : null,
    }
    const ev = this.events(t)
    return t.agent === "claude"
      ? new ClaudeChat(opts, ev)
      : t.agent === "codex"
        ? new CodexChat(opts, ev)
        : new AcpChat(opts, ev)
  }

  /** the arco agent's instructions, with the project it belongs to, as a file for the agent to read. */
  private instructions(): string {
    const i = this.rt.info
    const dir = path.join(paths.home, "chats")
    mkdirSync(dir, { recursive: true })
    const file = path.join(dir, `${i.id}-instructions.md`)
    const project = str(i.meta.project)
    writeFileSync(
      file,
      // its notes are arco's, in arco's folder: never in a project it runs in.
      AGENT_INSTRUCTIONS.replace("in NOTES.md in this folder", `in ${path.join(paths.agent, "NOTES.md")}`) +
        (project
          ? `\n\n## This chat\n\nYou're the arco agent of the project at ${i.worktreePath} (${path.basename(i.worktreePath)}). Its work starts there unless the user names another project.\n`
          : ""),
    )
    return file
  }

  private events(t: ChatTarget): DriverEvents {
    const sid = this.rt.info.id
    const stream = (kind: "assistant" | "thinking", id: string, delta: string) => {
      let it = this.get(id)
      if (!it) {
        it =
          kind === "assistant"
            ? { kind, id, at: Date.now(), text: "", streaming: true, agent: t.agent, model: this.turn.model ?? t.model }
            : { kind, id, at: Date.now(), text: "", streaming: true }
        this.put(it)
      }
      if (it.kind === "assistant" || it.kind === "thinking") it.text += delta
      this.d.emit("chat.delta", { id: sid, delta: { item: id, text: delta } })
    }
    return {
      text: (id, delta) => stream("assistant", id, delta),
      message: (id, text) => {
        const was = this.get(id)
        this.put({
          kind: "assistant",
          id,
          at: was?.at ?? Date.now(),
          text,
          streaming: false,
          agent: t.agent,
          model: this.turn.model ?? t.model,
        })
      },
      thinking: (id, text, done) => {
        // thinking it doesn't show (an empty block) isn't said.
        if (!done) return text ? stream("thinking", id, text) : undefined
        const was = this.get(id)
        if (!text && !(was?.kind === "thinking" && was.text)) return
        this.put({
          kind: "thinking",
          id,
          at: was?.at ?? Date.now(),
          text: text || (was?.kind === "thinking" ? was.text : ""),
          streaming: false,
        })
      },
      tool: (x) => {
        const was = this.get(x.id)
        const before = was?.kind === "tool" ? was : null
        this.put({
          kind: "tool",
          id: x.id,
          at: before?.at ?? Date.now(),
          name: x.name || before?.name || "tool",
          title: x.title || before?.title || "",
          status: x.status,
          output: x.output ?? before?.output ?? null,
        })
      },
      approve: (a) => {
        const id = `ask-${a.id}`
        this.put({
          kind: "approval",
          id,
          at: Date.now(),
          tool: a.tool,
          detail: a.detail,
          status: "pending",
          canAlways: a.canAlways,
        })
        this.d.patch(this.rt, { status: "waiting", attention: "permission" })
        return new Promise((resolve) => {
          this.asks.set(id, (ans) => {
            const it = this.get(id)
            if (it?.kind === "approval") this.put({ ...it, status: ans.allow ? "allowed" : "denied" })
            if (this.busy && !this.stopped) this.d.patch(this.rt, { status: "working", attention: null })
            resolve(ans)
          })
        })
      },
      session: (id) => {
        if (this.rt.info.agentSessionId !== id) this.d.patch(this.rt, { agentSessionId: id })
      },
      model: (m) => {
        this.turn.model = m
      },
      usage: (u) => {
        this.turn.usage = u
      },
      limits: () => {},
      error: (message) => this.notice(message, "error"),
    }
  }

  private async runTurn(q: Queued) {
    const t = this.target
    const label = adapterFor(t.agent).label
    const started = Date.now()
    this.turn = { usage: null, model: null }
    this.d.patch(this.rt, {
      status: "working",
      attention: null,
      meta: { ...this.rt.info.meta, turnStartedAt: started },
    })
    let prompt = q.text
    let end = "completed"
    try {
      const fresh =
        !this.driver?.alive ||
        !this.on ||
        this.on.agent !== t.agent ||
        this.on.accountId !== t.accountId ||
        (t.agent === "claude" && this.on.effort !== t.effort)
      if (fresh) {
        this.driver?.stop()
        const last = this.rt.info.meta.chatLast as { agent: AgentKind; accountId: string | null } | undefined
        // the same agent and account go on with their own conversation; another is given this one.
        const same = Boolean(last && last.agent === t.agent && last.accountId === t.accountId)
        const resumeId = same ? this.rt.info.agentSessionId : null
        const upTo = q.item ? (this.at.get(q.item) ?? this.items.length) : this.items.length
        const before = this.items.slice(0, upTo)
        const takeover = !resumeId && before.some((x) => x.kind === "assistant")
        this.driver = this.makeDriver(t, resumeId)
        this.on = { agent: t.agent, accountId: t.accountId, effort: t.effort }
        await this.driver.start()
        if (takeover) prompt = takeoverPrompt(before, q.text)
        this.d.setMeta(this.rt, { chatLast: { agent: t.agent, accountId: t.accountId } })
      }
      end = (await this.driver!.turn(prompt, { model: t.model, effort: t.effort })).end
    } catch (e) {
      end = "failed"
      this.notice(`${label}: ${(e as Error)?.message ?? e}`, "error")
      this.driver?.stop()
      this.driver = null
      this.on = null
    }
    // whatever was still being written is as far as it got.
    for (const it of this.items)
      if ((it.kind === "assistant" || it.kind === "thinking") && it.streaming) this.put({ ...it, streaming: false })
    const u = this.turn.usage
    this.put({
      kind: "turn",
      id: this.nextId("t"),
      at: Date.now(),
      end,
      agent: t.agent,
      model: this.turn.model ?? t.model,
      accountId: t.accountId,
      tokens: u ? { input: u.input, output: u.output, cached: u.cached } : null,
      costUSD: u?.costUSD ?? null,
      durationMs: Date.now() - started,
    })
    // stopped: the status is the stop's to say.
    if (this.stopped) return
    this.d.patch(this.rt, {
      status: "waiting",
      attention: null,
      meta: { ...this.rt.info.meta, turnEndedAt: Date.now(), lastTurnAt: Date.now() },
    })
  }
}

/** a chat session's engine, made the first time it's needed (a daemon that restarted makes it again from its log). */
export function chatOf(d: Daemon, rt: Runtime): ChatEngine {
  if (rt.info.meta.transport !== "chat") throw new ArcoError("invalid_state", `${rt.info.id} isn't a chat.`)
  rt.chat ??= new ChatEngine(d, rt)
  return rt.chat
}
