/**
 * a conversation as another agent can read it: what the user asked, what the agent answered, and what it did (each
 * tool call, with what came back, cut short), read from the agent's own record. when a task moves to another agent,
 * the next one gets the whole conversation as a file in the worktree, instead of a summary of it.
 *
 * readers: Claude Code's transcript, Codex's rollout, OpenCode's database, Antigravity's transcript. nothing is
 * summarized by a model; long tool output is cut, and when the whole is too long the oldest exchanges are left out
 * (the first request stays).
 */
import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs"
import { Database } from "bun:sqlite"
import { agyUserRequest } from "../agents/antigravity.ts"

export interface ToolCall {
  name: string
  input: string
  /** what came back; null when nothing is recorded (cut short, still running). */
  output: string | null
  error?: boolean
}

export interface ConversationEntry {
  role: "user" | "assistant"
  text: string
  tools: ToolCall[]
  /** epoch ms, when the record says. */
  at: number | null
}

/** how much of each part is kept. */
export const CONVERSATION_LIMITS = {
  /** a tool call's input. */
  input: 600,
  /** what a tool call returned. */
  output: 1500,
  /** one message. */
  message: 20_000,
  /** the whole file: past it, the oldest exchanges are left out. */
  total: 400_000,
}

/** at most the last `maxBytes` of a file, as lines (a record can be large; a partial first line is dropped). */
function lines(file: string, maxBytes = 64 * 1024 * 1024): string[] {
  if (!existsSync(file)) return []
  const size = statSync(file).size
  const start = Math.max(0, size - maxBytes)
  const buf = Buffer.alloc(size - start)
  const fd = openSync(file, "r")
  try {
    readSync(fd, buf, 0, buf.length, start)
  } finally {
    closeSync(fd)
  }
  const out = buf.toString("utf8").split("\n")
  if (start > 0) out.shift()
  return out
}

function parse(line: string): any {
  try {
    return JSON.parse(line)
  } catch {
    return null
  }
}

const time = (v: unknown): number | null => {
  const t = typeof v === "number" ? v : typeof v === "string" ? Date.parse(v) : Number.NaN
  return Number.isFinite(t) ? t : null
}

/** a value as text: strings as they are, anything else as JSON. */
function text(v: unknown): string {
  if (v === null || v === undefined) return ""
  if (typeof v === "string") return v
  try {
    return JSON.stringify(v)
  } catch {
    return String(v)
  }
}

/** a tool's arguments, as `key: value` pairs where they're an object. */
function inputText(v: unknown): string {
  if (typeof v === "string") {
    const o = parse(v)
    if (o && typeof o === "object" && !Array.isArray(o)) return inputText(o)
    return v
  }
  if (v && typeof v === "object" && !Array.isArray(v))
    return Object.entries(v as Record<string, unknown>)
      .map(([k, x]) => `${k}: ${text(x).replace(/\s+/g, " ")}`)
      .join(", ")
  return text(v)
}

/** what a Claude tool result holds: its text parts. */
function claudeResult(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return text(content)
  return content
    .map((c: any) => (c?.type === "text" && typeof c.text === "string" ? c.text : c?.type === "image" ? "[image]" : ""))
    .filter(Boolean)
    .join("\n")
}

/** Claude Code's own bookkeeping in a user message: slash commands, their output, reminders. */
const CLAUDE_NOISE = /^\s*<(local-command-stdout|local-command-stderr|command-name|command-message|system-reminder)>/

/** Claude Code's transcript (projects/<folder>/<id>.jsonl): the main thread, sub-agents' own threads left out. */
export function readClaudeConversation(file: string): ConversationEntry[] {
  const out: ConversationEntry[] = []
  const calls = new Map<string, ToolCall>()
  let cur: ConversationEntry | null = null
  for (const line of lines(file)) {
    if (!line.includes('"type"')) continue
    const o = parse(line)
    if (!o || o.isSidechain || (o.type !== "user" && o.type !== "assistant")) continue
    const content = o.message?.content
    const at = time(o.timestamp)
    if (o.type === "user") {
      if (o.isMeta) continue
      const parts =
        typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : []
      const said: string[] = []
      for (const c of parts) {
        if (c?.type === "tool_result") {
          const call = calls.get(String(c.tool_use_id ?? ""))
          if (call) {
            call.output = claudeResult(c.content)
            if (c.is_error) call.error = true
          }
        } else if (c?.type === "text" && typeof c.text === "string" && !CLAUDE_NOISE.test(c.text)) said.push(c.text)
        else if (c?.type === "image") said.push("[image]")
      }
      if (said.length) {
        cur = null
        out.push({ role: "user", text: said.join("\n"), tools: [], at })
      }
      continue
    }
    if (!cur) {
      cur = { role: "assistant", text: "", tools: [], at }
      out.push(cur)
    }
    for (const c of Array.isArray(content) ? content : []) {
      if (c?.type === "text" && typeof c.text === "string" && c.text.trim())
        cur.text = cur.text ? `${cur.text}\n\n${c.text}` : c.text
      else if (c?.type === "tool_use") {
        const call: ToolCall = { name: String(c.name ?? "tool"), input: inputText(c.input), output: null }
        cur.tools.push(call)
        if (c.id) calls.set(String(c.id), call)
      }
    }
  }
  return out
}

/** what Codex puts in the user's place before the first request: its environment and instructions. */
const CODEX_PREAMBLE =
  /^\s*(<environment_context>|<user_instructions>|<permissions instructions>|# AGENTS\.md instructions)/

/** a Codex tool's output: plain, or JSON with the output inside. */
function codexOutput(v: unknown): string {
  if (typeof v === "string") {
    const o = parse(v)
    if (o && typeof o === "object" && typeof o.output === "string") return o.output
    return v
  }
  if (v && typeof v === "object" && typeof (v as any).output === "string") return (v as any).output
  if (v && typeof v === "object" && typeof (v as any).content === "string") return (v as any).content
  return text(v)
}

/** Codex's rollout (sessions/…/rollout-<time>-<id>.jsonl): its response items, in order. */
export function readCodexConversation(file: string): ConversationEntry[] {
  const out: ConversationEntry[] = []
  const calls = new Map<string, ToolCall>()
  let cur: ConversationEntry | null = null
  const assistant = (at: number | null) => {
    if (!cur) {
      cur = { role: "assistant", text: "", tools: [], at }
      out.push(cur)
    }
    return cur
  }
  for (const line of lines(file)) {
    if (!line.includes("response_item")) continue
    const o = parse(line)
    const p = o?.payload
    if (o?.type !== "response_item" || !p) continue
    const at = time(o.timestamp)
    if (p.type === "message") {
      const said = (Array.isArray(p.content) ? p.content : [])
        .map((c: any) => (typeof c?.text === "string" ? c.text : ""))
        .filter(Boolean)
        .join("\n")
      if (p.role === "user") {
        if (!said.trim() || CODEX_PREAMBLE.test(said)) continue
        cur = null
        out.push({ role: "user", text: said, tools: [], at })
      } else if (p.role === "assistant" && said.trim()) {
        const a = assistant(at)
        a.text = a.text ? `${a.text}\n\n${said}` : said
      }
    } else if (p.type === "function_call" || p.type === "custom_tool_call" || p.type === "local_shell_call") {
      const input =
        p.type === "local_shell_call"
          ? text(Array.isArray(p.action?.command) ? p.action.command.join(" ") : p.action)
          : inputText(p.type === "custom_tool_call" ? p.input : p.arguments)
      const call: ToolCall = {
        name: String(p.name ?? (p.type === "local_shell_call" ? "shell" : "tool")),
        input,
        output: null,
      }
      assistant(at).tools.push(call)
      if (p.call_id) calls.set(String(p.call_id), call)
    } else if (p.type === "function_call_output" || p.type === "custom_tool_call_output") {
      const call = calls.get(String(p.call_id ?? ""))
      if (call) call.output = codexOutput(p.output)
    }
  }
  return out
}

/** OpenCode's database (opencode.db, session_message): the user's messages and the assistant's parts. */
export function readOpencodeConversation(dbFile: string, sessionId: string): ConversationEntry[] {
  if (!existsSync(dbFile)) return []
  const out: ConversationEntry[] = []
  let db: Database | null = null
  try {
    db = new Database(dbFile, { readonly: true })
    const rows = db
      .query(
        "select type, data, time_created from session_message where session_id = ? and type in ('user', 'assistant') order by seq",
      )
      .all(sessionId) as { type: string; data: string; time_created: number | null }[]
    let cur: ConversationEntry | null = null
    for (const r of rows) {
      const d = parse(r.data) ?? {}
      const at = time(r.time_created)
      const parts: any[] = Array.isArray(d.content) ? d.content : Array.isArray(d.parts) ? d.parts : []
      if (r.type === "user") {
        const said = [typeof d.text === "string" ? d.text : "", ...parts.map((c) => (c?.type === "text" ? c.text : ""))]
          .filter((x) => typeof x === "string" && x.trim())
          .join("\n")
        if (!said) continue
        cur = null
        out.push({ role: "user", text: said, tools: [], at })
        continue
      }
      if (!cur) {
        cur = { role: "assistant", text: "", tools: [], at }
        out.push(cur)
      }
      for (const c of parts) {
        if (c?.type === "text" && typeof c.text === "string" && c.text.trim())
          cur.text = cur.text ? `${cur.text}\n\n${c.text}` : c.text
        else if (c && /tool/.test(String(c.type))) {
          const state = c.state ?? {}
          cur.tools.push({
            name: String(c.tool ?? c.name ?? "tool"),
            input: inputText(state.input ?? c.input ?? c.args),
            output:
              state.output !== undefined || c.output !== undefined
                ? text(state.output ?? c.output)
                : state.error
                  ? text(state.error)
                  : null,
            ...(state.error ? { error: true } : {}),
          })
        }
      }
    }
  } catch {
    // a database it can't read gives what was read so far.
  } finally {
    db?.close()
  }
  return out
}

/** Antigravity's transcript: USER_INPUT and PLANNER_RESPONSE steps, with the tools each response called. */
export function readAntigravityConversation(file: string): ConversationEntry[] {
  const out: ConversationEntry[] = []
  let cur: ConversationEntry | null = null
  for (const line of lines(file)) {
    const o = parse(line)
    if (!o) continue
    const at = time(o.timestamp ?? o.created_at)
    if (o.type === "USER_INPUT") {
      const said = agyUserRequest(typeof o.content === "string" ? o.content : null)
      if (!said) continue
      cur = null
      out.push({ role: "user", text: said, tools: [], at })
    } else if (o.type === "PLANNER_RESPONSE") {
      if (!cur) {
        cur = { role: "assistant", text: "", tools: [], at }
        out.push(cur)
      }
      if (typeof o.content === "string" && o.content.trim())
        cur.text = cur.text ? `${cur.text}\n\n${o.content}` : o.content
      for (const t of Array.isArray(o.tool_calls) ? o.tool_calls : [])
        cur.tools.push({ name: String(t?.name ?? "tool"), input: inputText(t?.args ?? t?.arguments), output: null })
    }
  }
  return out
}

function cut(s: string, max: number): string {
  const t = s.trim()
  if (t.length <= max) return t
  return `${t.slice(0, max)}\n… (${t.length - max} more characters)`
}

const indent = (s: string, by: string) =>
  s
    .split("\n")
    .map((l) => by + l)
    .join("\n")

function clock(at: number | null): string {
  if (at === null) return ""
  const d = new Date(at)
  return ` · ${d.toISOString().slice(0, 16).replace("T", " ")} UTC`
}

function entryMarkdown(e: ConversationEntry, agentLabel: string): string {
  const head = `## ${e.role === "user" ? "User" : agentLabel}${clock(e.at)}`
  const body: string[] = []
  if (e.text.trim()) body.push(cut(e.text, CONVERSATION_LIMITS.message))
  for (const t of e.tools) {
    body.push(`- tool ${t.name}: ${cut(t.input, CONVERSATION_LIMITS.input).replace(/\n/g, " ")}`)
    if (t.output?.trim()) body.push(indent(cut(t.output, CONVERSATION_LIMITS.output), t.error ? "  ! " : "  | "))
  }
  return [head, "", ...(body.length ? body : ["(nothing recorded)"])].join("\n")
}

export interface ConversationHeader {
  /** the agent, as people know it ("Claude Code"). */
  agentLabel: string
  model: string | null
  sessionId: string
  /** the record it was read from. */
  source: string
}

/**
 * the conversation as markdown, for the agent taking it over. past the total limit, the oldest exchanges are left out
 * (the first request always stays), and it says how many.
 */
export function conversationMarkdown(entries: ConversationEntry[], h: ConversationHeader): string {
  const intro = [
    "# The conversation so far",
    "",
    `This is the record of the conversation ${h.agentLabel}${h.model ? ` (model ${h.model})` : ""} had while working on this task, in this worktree (arco session ${h.sessionId}). You are taking the work over: read it as your own memory of what was asked, decided and done. Each tool call shows its input, and what it returned, cut short.`,
    "",
    `Read from ${h.source}.`,
  ].join("\n")
  const parts = entries.map((e) => entryMarkdown(e, h.agentLabel))
  const firstUser = entries.findIndex((e) => e.role === "user")
  let total = intro.length + parts.reduce((n, p) => n + p.length + 2, 0)
  // over the limit: drop the oldest, after the first request, until it fits.
  let dropped = 0
  let from = firstUser + 1
  while (total > CONVERSATION_LIMITS.total && from < parts.length - 1) {
    total -= parts[from]!.length + 2
    from++
    dropped++
  }
  const kept = dropped
    ? [
        ...parts.slice(0, firstUser + 1),
        `(${dropped} exchange${dropped === 1 ? "" : "s"} left out here: the conversation is longer than this file keeps.)`,
        ...parts.slice(from),
      ]
    : parts
  return [intro, ...kept].join("\n\n") + "\n"
}
