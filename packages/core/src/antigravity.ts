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
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, statSync } from "node:fs"
import { jsonKeyState, readJson, setJsonKey, tryEntry, type EntryResult, type EntryState } from "./agentconfig.ts"
import { portablePath, shellQuote } from "./paths.ts"
import type { UsageInfo } from "./types.ts"

export const ANTIGRAVITY_HOOK_EVENTS = ["SessionStart", "PreInvocation", "Stop"] as const

/** ~/.gemini, where agy keeps its configuration. */
export function geminiHome(): string {
  return path.join(os.homedir(), ".gemini")
}

export function antigravityFiles() {
  const config = path.join(geminiHome(), "config")
  return { hooks: path.join(config, "hooks.json"), mcp: path.join(config, "mcp_config.json") }
}

export function antigravityHookCommand(selfArgv: string[], event: string) {
  return [...selfArgv.map((a) => shellQuote(portablePath(a))), "hook", "antigravity", event].join(" ")
}

function hooksEntry(selfArgv: string[]) {
  const entry: Record<string, unknown> = {}
  // These events take a flat list of handlers (only the tool events group them under a matcher).
  for (const e of ANTIGRAVITY_HOOK_EVENTS) entry[e] = [{ type: "command", command: antigravityHookCommand(selfArgv, e), timeout: 10 }]
  return entry
}

function mcpEntry(selfArgv: string[]) {
  const [command, ...args] = selfArgv
  // A wait for sub-agents can take as long as they do.
  return { command, args: [...args, "mcp"], timeoutSeconds: 3600 }
}

/** Make sure arco's entries are in agy's global files, pointing at this arco. */
export function ensureAntigravitySetup(selfArgv: string[]): { hooks: EntryResult; mcp: EntryResult } {
  const f = antigravityFiles()
  return {
    hooks: tryEntry(f.hooks, () => setJsonKey(f.hooks, ["arco"], hooksEntry(selfArgv))),
    mcp: tryEntry(f.mcp, () => setJsonKey(f.mcp, ["mcpServers", "arco"], mcpEntry(selfArgv))),
  }
}

export function removeAntigravitySetup(): { hooks: EntryResult; mcp: EntryResult } {
  const f = antigravityFiles()
  return { hooks: tryEntry(f.hooks, () => setJsonKey(f.hooks, ["arco"], null)), mcp: tryEntry(f.mcp, () => setJsonKey(f.mcp, ["mcpServers", "arco"], null)) }
}

/** Whether arco's entries are present, and whether they run this arco. */
export function antigravitySetupStatus(selfArgv: string[]): { file: string; state: EntryState; error?: string }[] {
  const f = antigravityFiles()
  return [jsonKeyState(f.hooks, ["arco"], hooksEntry(selfArgv)), jsonKeyState(f.mcp, ["mcpServers", "arco"], mcpEntry(selfArgv))]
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
 * Whether agy starts in its auto mode: the user's agentMode is "auto", or unset (agy then picks auto
 * where the account has it).
 */
export function antigravityAutoMode(): boolean {
  const mode = userSettings().agentMode
  return mode === undefined || mode === "auto"
}

const samePath = (a: string, b: string) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()

/**
 * Settings for one session (`agy --settings`, never saved). A key given here replaces the user's
 * for the session, so the user's own entries are carried in:
 *  - trust: a worktree of a repository the user trusts, and a sub-agent's folder (its parent already
 *    works there), are trusted too, instead of a prompt nobody may be watching.
 *  - the arco tools run without asking; a research sub-agent may not write files.
 *  - sub-agents don't stop to wait for a review of their plan.
 * null when nothing differs from the user's settings.
 */
export function antigravitySessionSettings(o: { cwd: string; repoPath: string | null; role: "research" | "build" | null; tools: boolean }): Record<string, unknown> | null {
  const user = userSettings()
  const out: Record<string, unknown> = {}
  const trusted: string[] = Array.isArray(user.trustedWorkspaces) ? user.trustedWorkspaces.filter((t: unknown) => typeof t === "string") : []
  const repoTrusted = o.repoPath ? trusted.some((t) => samePath(t, o.repoPath!)) : false
  if ((repoTrusted || o.role) && !trusted.some((t) => samePath(t, o.cwd))) out.trustedWorkspaces = [...trusted, o.cwd]
  const perms = user.permissions && typeof user.permissions === "object" ? user.permissions : {}
  const allow: string[] = Array.isArray(perms.allow) ? [...perms.allow] : []
  const deny: string[] = Array.isArray(perms.deny) ? [...perms.deny] : []
  if (o.tools && !allow.includes("mcp(arco/*)")) allow.push("mcp(arco/*)")
  if (o.role === "research" && !deny.includes("write_file(*)")) deny.push("write_file(*)")
  if (allow.length !== (perms.allow?.length ?? 0) || deny.length !== (perms.deny?.length ?? 0)) out.permissions = { ...perms, allow, deny }
  if (o.role) {
    out.artifactReviewPolicy = "always-proceed"
    out.showFeedbackSurvey = false
  }
  return Object.keys(out).length ? out : null
}

/** The tail of a file, without reading all of a long transcript. */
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
 * The agent's last reply in its latest turn, from an agy transcript: one JSON step per line, the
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
 * Tokens and model from an agy transcript: each model step reports its own input (cache reads
 * apart), output and cache-read counts. null when the transcript has none or can't be read.
 */
export function antigravityTranscriptUsage(transcriptPath: string): { model: string | null; tokens: NonNullable<UsageInfo["tokens"]> } | null {
  if (!transcriptPath || !existsSync(transcriptPath)) return null
  let text: string
  try {
    if (statSync(transcriptPath).size > 64 * 1024 * 1024) return null
    text = readFileSync(transcriptPath, "utf8")
  } catch {
    return null
  }
  const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 }
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0)
  let model: string | null = null
  let steps = 0
  for (const line of text.split("\n")) {
    if (!line.includes("PLANNER_RESPONSE")) continue
    let o: any
    try {
      o = JSON.parse(line)
    } catch {
      continue
    }
    if (o?.type !== "PLANNER_RESPONSE" || (typeof o.input_tokens !== "number" && typeof o.output_tokens !== "number")) continue
    tokens.input += n(o.input_tokens)
    tokens.output += n(o.output_tokens)
    tokens.cacheRead += n(o.cache_read_tokens)
    if (typeof o.model === "string" && o.model) model = o.model
    steps++
  }
  return steps ? { model, tokens } : null
}

/**
 * Plan limits from `agy usage`, one line per model group: "<group>\t<Weekly Limit Remaining>\t<n>%\t<reset time>".
 * null when no line reads that way.
 */
export function parseAntigravityUsage(text: string): UsageInfo["limits"] {
  const out: NonNullable<UsageInfo["limits"]> = []
  for (const line of text.split(/\r?\n/)) {
    const [group, label, pct, reset] = line.split("\t").map((x) => x.trim())
    const m = /^(\d+(?:\.\d+)?)%$/.exec(pct ?? "")
    if (!group || !label || !m || !/remaining/i.test(label)) continue
    const windowMinutes = /week/i.test(label) ? 10080 : /daily|day/i.test(label) ? 1440 : null
    const window = windowMinutes === 10080 ? "weekly" : windowMinutes === 1440 ? "daily" : label.replace(/\s*limit remaining$/i, "").toLowerCase()
    const at = reset ? Date.parse(reset) : NaN
    out.push({ name: `${group.replace(/\s*models?$/i, "")} ${window}`.trim(), usedPercent: Math.max(0, 100 - Number(m[1])), windowMinutes, resetsAt: Number.isFinite(at) ? at : null })
  }
  return out.length ? out : null
}
