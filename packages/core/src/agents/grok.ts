/**
 * Grok Build's CLI (`grok`, formerly Cursor's agent CLI).
 *
 * grok loads hooks from every file in ~/.grok/hooks/ (all of them, merged, once the folder is
 * trusted) and MCP servers from ~/.grok/config.toml; neither can be given per run. arco keeps a hooks
 * file of its own (~/.grok/hooks/arco.json) and one table in config.toml, [mcp_servers.arco]
 * (agentconfig.ts). they are there only while arco runs grok (the daemon removes them when the last
 * session ends, unless the user installed them to stay): while any hook of the user's exists, grok
 * asks for folder trust in nearly every folder, arco's sessions or not.
 *
 *  - hooks: `arco hook grok <event>`, which exits at once outside an arco session. each entry gives
 *    the program and its `args`, so grok starts it directly: no shell (on Windows pwsh, Windows
 *    PowerShell or Git Bash, whichever it finds) and no quoting. Stop carries the turn's last
 *    message; an interrupted turn ends with StopCancelled instead.
 *  - MCP: `arco mcp`, with the session's variables passed by name (${VAR}), so outside an arco
 *    session it offers no tools.
 */
import os from "node:os"
import path from "node:path"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { setOwnFile, setTomlTable, tomlTableState, tryEntry, type EntryResult, type EntryState } from "./agentconfig.ts"
import type { UsageInfo } from "../types.ts"
export const GROK_HOOK_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "Stop",
  "StopFailure",
  "StopCancelled",
  "Notification",
] as const

export function grokHome(): string {
  return process.env.GROK_HOME || path.join(os.homedir(), ".grok")
}

/**
 * a session's tokens and cost as grok keeps them: <GROK_HOME>/sessions/<folder, URL-encoded>/<id>/usage.json.
 * its cost is in ticks of 1e-10 USD; input tokens include the cached ones, as in OpenAI's usage.
 */
export function grokSessionUsage(sessionId: string, cwd: string | null): UsageInfo | null {
  const root = path.join(grokHome(), "sessions")
  let file = cwd ? path.join(root, encodeURIComponent(cwd), sessionId, "usage.json") : null
  if (!file || !existsSync(file)) {
    // grok may have written the folder another way (case, separators): look for the session itself.
    file = null
    try {
      for (const dir of readdirSync(root)) {
        const f = path.join(root, dir, sessionId, "usage.json")
        if (existsSync(f)) {
          file = f
          break
        }
      }
    } catch {}
  }
  if (!file) return null
  try {
    const j = JSON.parse(readFileSync(file, "utf8"))
    const s = j?.session
    if (!s || typeof s !== "object") return null
    const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0)
    const updated = Date.parse(String(j.updatedAt ?? ""))
    return {
      model: typeof s.primaryModelId === "string" ? s.primaryModelId : null,
      tokens: {
        input: n(s.inputTokens),
        output: n(s.outputTokens),
        cacheRead: n(s.cachedReadTokens),
        cacheWrite: n(s.cacheCreationTokens),
        reasoning: n(s.reasoningTokens),
      },
      tokensSource: "reported",
      costUSD: typeof s.costUsdTicks === "number" ? s.costUsdTicks / 1e10 : null,
      costSource: typeof s.costUsdTicks === "number" ? "reported" : "unknown",
      costNote: null,
      limits: null,
      limitsSource: "unknown",
      plan: null,
      updatedAt: Number.isFinite(updated) ? updated : Date.now(),
    }
  } catch {
    return null
  }
}

export function grokFiles() {
  return { hooks: path.join(grokHome(), "hooks", "arco.json"), config: path.join(grokHome(), "config.toml") }
}

/** a hook entry that runs `arco hook grok <event>`: the program, and its arguments in `args`. */
export function grokHookEntry(selfArgv: string[], event: string) {
  const [command, ...rest] = selfArgv
  return { type: "command", command: command!, args: [...rest, "hook", "grok", event], timeout: 10 }
}

function hooksFile(hookArgv: string[]) {
  const hooks: Record<string, unknown> = {}
  for (const e of GROK_HOOK_EVENTS) hooks[e] = [{ hooks: [grokHookEntry(hookArgv, e)] }]
  return JSON.stringify({ hooks }, null, 2) + "\n"
}

const SESSION_VARS = ["ARCO_SESSION_ID", "ARCO_TOOLS", "ARCO_SOCKET", "ARCO_HOME"]

function mcpTable(selfArgv: string[]) {
  const [command, ...args] = selfArgv
  return {
    command: command!,
    args: [...args, "mcp"],
    env: Object.fromEntries(SESSION_VARS.map((v) => [v, `\${${v}}`])),
    startup_timeout_sec: 30,
    // a wait for sub-agents can take as long as they do.
    tool_timeout_sec: 3600,
  }
}

function tomlLines(t: ReturnType<typeof mcpTable>): string[] {
  const s = (v: string) => JSON.stringify(v)
  return [
    `command = ${s(t.command)}`,
    `args = [${t.args.map(s).join(", ")}]`,
    `env = { ${Object.entries(t.env)
      .map(([k, v]) => `${k} = ${s(v)}`)
      .join(", ")} }`,
    `startup_timeout_sec = ${t.startup_timeout_sec}`,
    `tool_timeout_sec = ${t.tool_timeout_sec}`,
  ]
}

/** arco's entries in grok's files: hooks run `hookArgv` (arco-hook, or arco itself), the MCP server arco. */
export function ensureGrokSetup(selfArgv: string[], hookArgv = selfArgv): { hooks: EntryResult; mcp: EntryResult } {
  const f = grokFiles()
  return {
    hooks: tryEntry(f.hooks, () => setOwnFile(f.hooks, hooksFile(hookArgv))),
    mcp: tryEntry(f.config, () => setTomlTable(f.config, "mcp_servers.arco", tomlLines(mcpTable(selfArgv)))),
  }
}

export function removeGrokSetup(): { hooks: EntryResult; mcp: EntryResult } {
  const f = grokFiles()
  return {
    hooks: tryEntry(f.hooks, () => setOwnFile(f.hooks, null)),
    mcp: tryEntry(f.config, () => setTomlTable(f.config, "mcp_servers.arco", null)),
  }
}

export function grokSetupStatus(
  selfArgv: string[],
  hookArgv = selfArgv,
): { file: string; state: EntryState; error?: string }[] {
  const f = grokFiles()
  const text = existsSync(f.hooks) ? readFileSync(f.hooks, "utf8") : null
  const hooks = {
    file: f.hooks,
    state: (text === null ? "missing" : text === hooksFile(hookArgv) ? "installed" : "stale") as EntryState,
  }
  return [hooks, tomlTableState(f.config, ["mcp_servers", "arco"], mcpTable(selfArgv))]
}
