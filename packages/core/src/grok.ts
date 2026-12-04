/**
 * Grok Build's CLI (`grok`, formerly Cursor's agent CLI).
 *
 * grok loads hooks from every file in ~/.grok/hooks/ (all of them, merged, once the folder is
 * trusted) and MCP servers from ~/.grok/config.toml; neither can be given per run. arco keeps a hooks
 * file of its own (~/.grok/hooks/arco.json) and one table in config.toml, [mcp_servers.arco]
 * (agentconfig.ts). They are there only while arco runs grok (the daemon removes them when the last
 * session ends, unless the user installed them to stay): while any hook of the user's exists, grok
 * asks for folder trust in nearly every folder, arco's sessions or not.
 *
 *  - hooks: `arco hook grok <event>`, which exits at once outside an arco session. Each entry gives
 *    the program and its `args`, so grok starts it directly: no shell (on Windows pwsh, Windows
 *    PowerShell or Git Bash, whichever it finds) and no quoting. Stop carries the turn's last
 *    message; an interrupted turn ends with StopCancelled instead.
 *  - MCP: `arco mcp`, with the session's variables passed by name (${VAR}), so outside an arco
 *    session it offers no tools.
 */
import os from "node:os"
import path from "node:path"
import { existsSync, readFileSync } from "node:fs"
import { setOwnFile, setTomlTable, tomlTableState, tryEntry, type EntryResult, type EntryState } from "./agentconfig.ts"
export const GROK_HOOK_EVENTS = ["SessionStart", "UserPromptSubmit", "Stop", "StopFailure", "StopCancelled", "Notification"] as const

export function grokHome(): string {
  return process.env.GROK_HOME || path.join(os.homedir(), ".grok")
}

export function grokFiles() {
  return { hooks: path.join(grokHome(), "hooks", "arco.json"), config: path.join(grokHome(), "config.toml") }
}

/** A hook entry that runs `arco hook grok <event>`: the program, and its arguments in `args`. */
export function grokHookEntry(selfArgv: string[], event: string) {
  const [command, ...rest] = selfArgv
  return { type: "command", command: command!, args: [...rest, "hook", "grok", event], timeout: 10 }
}

function hooksFile(selfArgv: string[]) {
  const hooks: Record<string, unknown> = {}
  for (const e of GROK_HOOK_EVENTS) hooks[e] = [{ hooks: [grokHookEntry(selfArgv, e)] }]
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
    // A wait for sub-agents can take as long as they do.
    tool_timeout_sec: 3600,
  }
}

function tomlLines(t: ReturnType<typeof mcpTable>): string[] {
  const s = (v: string) => JSON.stringify(v)
  return [
    `command = ${s(t.command)}`,
    `args = [${t.args.map(s).join(", ")}]`,
    `env = { ${Object.entries(t.env).map(([k, v]) => `${k} = ${s(v)}`).join(", ")} }`,
    `startup_timeout_sec = ${t.startup_timeout_sec}`,
    `tool_timeout_sec = ${t.tool_timeout_sec}`,
  ]
}

export function ensureGrokSetup(selfArgv: string[]): { hooks: EntryResult; mcp: EntryResult } {
  const f = grokFiles()
  return {
    hooks: tryEntry(f.hooks, () => setOwnFile(f.hooks, hooksFile(selfArgv))),
    mcp: tryEntry(f.config, () => setTomlTable(f.config, "mcp_servers.arco", tomlLines(mcpTable(selfArgv)))),
  }
}

export function removeGrokSetup(): { hooks: EntryResult; mcp: EntryResult } {
  const f = grokFiles()
  return { hooks: tryEntry(f.hooks, () => setOwnFile(f.hooks, null)), mcp: tryEntry(f.config, () => setTomlTable(f.config, "mcp_servers.arco", null)) }
}

export function grokSetupStatus(selfArgv: string[]): { file: string; state: EntryState; error?: string }[] {
  const f = grokFiles()
  const text = existsSync(f.hooks) ? readFileSync(f.hooks, "utf8") : null
  const hooks = { file: f.hooks, state: (text === null ? "missing" : text === hooksFile(selfArgv) ? "installed" : "stale") as EntryState }
  return [hooks, tomlTableState(f.config, ["mcp_servers", "arco"], mcpTable(selfArgv))]
}
