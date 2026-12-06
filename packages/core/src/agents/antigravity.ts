/**
 * Google's Antigravity CLI (`agy`).
 *
 * agy reads hooks and MCP servers only from global files (~/.gemini/config/hooks.json and
 * mcp_config.json) or from the workspace's .agents/ folder; nothing can be passed per run. arco
 * keeps the workspace untouched and owns one entry in each global file, named "arco"
 * (agentconfig.ts):
 *
 *  - hooks: `arco hook antigravity <event>`, which exits at once outside an arco session.
 *  - MCP: `arco mcp`, which offers no tools outside an arco session.
 */
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, realpathSync, statSync } from "node:fs"
import { Database } from "bun:sqlite"
import { jsonKeyState, readJson, setJsonKey, tryEntry, type EntryResult, type EntryState } from "./agentconfig.ts"
import { portablePath, shellQuote } from "../platform/paths.ts"
import type { UsageInfo } from "../types.ts"

export const ANTIGRAVITY_HOOK_EVENTS = ["SessionStart", "PreInvocation", "Stop"] as const

/**
 * ~/.gemini, where agy keeps its configuration and records. agy has no setting to move it;
 * ARCO_GEMINI_HOME points arco elsewhere (tests use it so they never touch the real one).
 */
export function geminiHome(): string {
  return process.env.ARCO_GEMINI_HOME || path.join(os.homedir(), ".gemini")
}

/** agy's own folder: conversations, transcripts, settings and logs. */
export function antigravityHome(): string {
  return path.join(geminiHome(), "antigravity-cli")
}

export function antigravityFiles() {
  const config = path.join(geminiHome(), "config")
  return { hooks: path.join(config, "hooks.json"), mcp: path.join(config, "mcp_config.json") }
}

export function antigravityHookCommand(selfArgv: string[], event: string) {
  return [...selfArgv.map((a) => shellQuote(portablePath(a))), "hook", "antigravity", event].join(" ")
}

function hooksEntry(hookArgv: string[]) {
  const entry: Record<string, unknown> = {}
  // these events take a flat list of handlers (only the tool events group them under a matcher).
  for (const e of ANTIGRAVITY_HOOK_EVENTS)
    entry[e] = [{ type: "command", command: antigravityHookCommand(hookArgv, e), timeout: 10 }]
  return entry
}

function mcpEntry(selfArgv: string[]) {
  const [command, ...args] = selfArgv
  // a wait for sub-agents can take as long as they do.
  return { command, args: [...args, "mcp"], timeoutSeconds: 3600 }
}

/** make sure arco's entries are in agy's global files, pointing at this arco (hooks: at `hookArgv`). */
export function ensureAntigravitySetup(
  selfArgv: string[],
  hookArgv = selfArgv,
): { hooks: EntryResult; mcp: EntryResult } {
  const f = antigravityFiles()
  return {
    hooks: tryEntry(f.hooks, () => setJsonKey(f.hooks, ["arco"], hooksEntry(hookArgv))),
    mcp: tryEntry(f.mcp, () => setJsonKey(f.mcp, ["mcpServers", "arco"], mcpEntry(selfArgv))),
  }
}

export function removeAntigravitySetup(): { hooks: EntryResult; mcp: EntryResult } {
  const f = antigravityFiles()
  return {
    hooks: tryEntry(f.hooks, () => setJsonKey(f.hooks, ["arco"], null)),
    mcp: tryEntry(f.mcp, () => setJsonKey(f.mcp, ["mcpServers", "arco"], null)),
  }
}

/** whether arco's entries are present, and whether they run this arco. */
export function antigravitySetupStatus(
  selfArgv: string[],
  hookArgv = selfArgv,
): { file: string; state: EntryState; error?: string }[] {
  const f = antigravityFiles()
  return [
    jsonKeyState(f.hooks, ["arco"], hooksEntry(hookArgv)),
    jsonKeyState(f.mcp, ["mcpServers", "arco"], mcpEntry(selfArgv)),
  ]
}

/** agy's own settings file (the user's choices, which a session's --settings must keep). */
export function antigravitySettingsFile(): string {
  return path.join(geminiHome(), "antigravity-cli", "settings.json")
}

function userSettings(): Record<string, any> {
  try {
    return readJson(antigravitySettingsFile()).data
  } catch {
    return {}
  }
}

/**
 * whether agy starts in its auto mode: the user's agentMode is "auto", or unset (agy then picks auto
 * where the account has it).
 */
export function antigravityAutoMode(): boolean {
  const mode = userSettings().agentMode
  return mode === undefined || mode === "auto"
}

/** a folder as the file system knows it: symlinks (macOS /var is /private/var) and short names resolved. */
function realFolder(p: string): string {
  try {
    return realpathSync.native(p)
  } catch {
    return path.resolve(p)
  }
}

/** the same folder, however each was written (agy keeps the path the user trusted it under). */
const samePath = (a: string, b: string) => realFolder(a).toLowerCase() === realFolder(b).toLowerCase()

/**
 * settings for one session (`agy --settings`, never saved). a key given here replaces the user's
 * for the session, so the user's own entries are carried in:
 *  - trust: a worktree of a repository the user trusts, and a sub-agent's folder (its parent already
 *    works there), are trusted too, instead of a prompt nobody may be watching.
 *  - the arco tools run without asking; a research sub-agent may not write files.
 *  - sub-agents don't stop to wait for a review of their plan.
 * null when nothing differs from the user's settings.
 */
export function antigravitySessionSettings(o: {
  cwd: string
  repoPath: string | null
  role: "research" | "build" | null
  tools: boolean
}): Record<string, unknown> | null {
  const user = userSettings()
  const out: Record<string, unknown> = {}
  const trusted: string[] = Array.isArray(user.trustedWorkspaces)
    ? user.trustedWorkspaces.filter((t: unknown) => typeof t === "string")
    : []
  const repoTrusted = o.repoPath ? trusted.some((t) => samePath(t, o.repoPath!)) : false
  if ((repoTrusted || o.role) && !trusted.some((t) => samePath(t, o.cwd))) out.trustedWorkspaces = [...trusted, o.cwd]
  const perms = user.permissions && typeof user.permissions === "object" ? user.permissions : {}
  const allow: string[] = Array.isArray(perms.allow) ? [...perms.allow] : []
  const deny: string[] = Array.isArray(perms.deny) ? [...perms.deny] : []
  if (o.tools && !allow.includes("mcp(arco/*)")) allow.push("mcp(arco/*)")
  if (o.role === "research" && !deny.includes("write_file(*)")) deny.push("write_file(*)")
  if (allow.length !== (perms.allow?.length ?? 0) || deny.length !== (perms.deny?.length ?? 0))
    out.permissions = { ...perms, allow, deny }
  if (o.role) {
    out.artifactReviewPolicy = "always-proceed"
    out.showFeedbackSurvey = false
  }
  return Object.keys(out).length ? out : null
}

/** the tail of a file, without reading all of a long transcript. */
function tail(file: string, max = 4 * 1024 * 1024): string {
  const fd = openSync(file, "r")
  try {
    const size = fstatSync(fd).size
    const start = Math.max(0, size - max)
    const buf = Buffer.alloc(size - start)
    readSync(fd, buf, 0, buf.length, start)
    return buf.toString("utf8")
  } finally {
    closeSync(fd)
  }
}

/**
 * the agent's last reply in its latest turn, from an agy transcript: one JSON step per line, the
 * user's input as USER_INPUT and the model's text as PLANNER_RESPONSE (a step that only calls tools
 * has no content). null when the turn has no reply, rather than an earlier turn's.
 */
export function antigravityLastText(transcriptPath: string): string | null {
  if (!transcriptPath || !existsSync(transcriptPath)) return null
  let text: string
  try {
    text = tail(transcriptPath)
  } catch {
    return null
  }
  const lines = text.split("\n").filter((l) => l.trim())
  for (let i = lines.length - 1; i >= 0; i--) {
    let o: any
    try {
      o = JSON.parse(lines[i]!)
    } catch {
      continue
    }
    if (o?.type === "USER_INPUT") return null
    if (o?.type === "PLANNER_RESPONSE" && typeof o.content === "string" && o.content.trim()) return o.content.trim()
  }
  return null
}

/**
 * tokens and model from an agy transcript: each model step reports its own input (cache reads
 * apart), output and cache-read counts. null when the transcript has none or can't be read.
 */
export function antigravityTranscriptUsage(
  transcriptPath: string,
): { model: string | null; tokens: NonNullable<UsageInfo["tokens"]> } | null {
  if (!transcriptPath || !existsSync(transcriptPath)) return null
  let text: string
  try {
    if (statSync(transcriptPath).size > 64 * 1024 * 1024) return null
    text = readFileSync(transcriptPath, "utf8")
  } catch {
    return null
  }
  const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 }
  let model: string | null = null
  let steps = 0
  for (const line of text.split("\n")) {
    if (!line.includes("PLANNER_RESPONSE")) continue
    const step = parseAgyStep(line)
    if (step?.type !== "PLANNER_RESPONSE" || !step.tokens) continue
    tokens.input += step.tokens.input
    tokens.output += step.tokens.output
    tokens.cacheRead += step.tokens.cacheRead
    if (step.model) model = step.model
    steps++
  }
  return steps ? { model, tokens } : null
}

/** one step of an agy transcript, as far as arco reads it. */
export interface AgyStep {
  type: string
  source: string | null
  at: number | null
  content: string | null
  toolCalls: number
  model: string | null
  /** the model's own counts for this step (input leaves out cache reads); null when it gave none. */
  tokens: { input: number; output: number; cacheRead: number } | null
}

export function parseAgyStep(line: string): AgyStep | null {
  if (!line.trim()) return null
  let o: any
  try {
    o = JSON.parse(line)
  } catch {
    return null
  }
  if (!o || typeof o.type !== "string") return null
  const at = typeof o.created_at === "string" ? Date.parse(o.created_at) : NaN
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0)
  const counted = typeof o.input_tokens === "number" || typeof o.output_tokens === "number"
  return {
    type: o.type,
    source: typeof o.source === "string" ? o.source : null,
    at: Number.isFinite(at) ? at : null,
    content: typeof o.content === "string" ? o.content : null,
    toolCalls: Array.isArray(o.tool_calls) ? o.tool_calls.length : 0,
    model: typeof o.model === "string" && o.model ? o.model : null,
    tokens: counted
      ? { input: n(o.input_tokens), output: n(o.output_tokens), cacheRead: n(o.cache_read_tokens) }
      : null,
  }
}

/** what the user typed, from a USER_INPUT step (agy wraps it in tags with metadata). */
export function agyUserRequest(content: string | null): string | null {
  if (!content) return null
  const m = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(content)
  return (m ? m[1]! : content).trim() || null
}

/** a conversation's transcript (agy writes a full one beside a shorter copy); null when there is none. */
export function antigravityTranscript(home: string, conversationId: string): string | null {
  const logs = path.join(home, "brain", conversationId, ".system_generated", "logs")
  for (const f of ["transcript_full.jsonl", "transcript.jsonl"]) {
    if (existsSync(path.join(logs, f))) return path.join(logs, f)
  }
  return null
}

const URI = /^file:\/\/\/[A-Za-z0-9%/._~:!$&'()*+,;=@-]*$/

/** the first file URI in a protobuf message, read with its length prefix (one or two bytes). */
function firstFileUri(b: Buffer): string | null {
  for (let at = b.indexOf("file:///"); at >= 1; at = b.indexOf("file:///", at + 1)) {
    const lengths: number[] = []
    if (b[at - 1]! < 0x80) {
      if (at >= 2 && b[at - 2]! >= 0x80) lengths.push((b[at - 2]! & 0x7f) | (b[at - 1]! << 7))
      lengths.push(b[at - 1]!)
    }
    for (const len of lengths) {
      if (at + len > b.length) continue
      const s = b.subarray(at, at + len).toString("utf8")
      if (URI.test(s)) return s
    }
  }
  return null
}

/**
 * the folder a conversation works in: the workspace in its store's metadata, the only place agy
 * writes it down. null when the store can't be read.
 */
export function antigravityConversationCwd(home: string, conversationId: string): string | null {
  const file = path.join(home, "conversations", `${conversationId}.db`)
  if (!existsSync(file)) return null
  let db: Database | null = null
  try {
    db = new Database(file, { readonly: true })
    const row = db.query("SELECT data FROM trajectory_metadata_blob LIMIT 1").get() as { data?: Uint8Array } | null
    const uri = row?.data ? firstFileUri(Buffer.from(row.data)) : null
    if (!uri) return null
    const p = fileURLToPath(uri)
    return p.length > 3 ? p.replace(/[\\/]+$/, "") : p
  } catch {
    return null
  } finally {
    db?.close()
  }
}

/**
 * plan limits from `agy usage`, one line per model group: "<group>\t<Weekly Limit Remaining>\t<n>%\t<reset time>".
 * null when no line reads that way.
 */
export function parseAntigravityUsage(text: string): UsageInfo["limits"] {
  const out: NonNullable<UsageInfo["limits"]> = []
  for (const line of text.split(/\r?\n/)) {
    const [group, label, pct, reset] = line.split("\t").map((x) => x.trim())
    const m = /^(\d+(?:\.\d+)?)%$/.exec(pct ?? "")
    if (!group || !label || !m || !/remaining/i.test(label)) continue
    const windowMinutes = /week/i.test(label) ? 10080 : /daily|day/i.test(label) ? 1440 : null
    const window =
      windowMinutes === 10080
        ? "weekly"
        : windowMinutes === 1440
          ? "daily"
          : label.replace(/\s*limit remaining$/i, "").toLowerCase()
    const at = reset ? Date.parse(reset) : NaN
    out.push({
      name: `${group.replace(/\s*models?$/i, "")} ${window}`.trim(),
      usedPercent: Math.max(0, 100 - Number(m[1])),
      windowMinutes,
      resetsAt: Number.isFinite(at) ? at : null,
    })
  }
  return out.length ? out : null
}
