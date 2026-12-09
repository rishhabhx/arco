/**
 * arco for agents it didn't start: an `arcocode` MCP server in the agent's own user-level config, which runs
 * `arco mcp --outside`. a Claude Code or Codex the user opens anywhere then has the arco agent's tools (overview,
 * start_session, wait_for_sessions, review, merge…), so it can run arco's sessions for them.
 *
 * it is a separate name from `arco`, the server arco gives the agents it starts: one never shadows the other, and
 * inside an arco session the outside server lists no tools (that session has arco's own). arco owns this one entry
 * per file and nothing else (agentconfig.ts): the user's entries stay, a file is backed up before arco first changes
 * it, and one arco can't parse is left alone.
 */
import os from "node:os"
import path from "node:path"
import type { AccountInfo, AgentKind } from "../types.ts"
import { jsonKeyState, setJsonKey, setTomlTable, tomlTableState, tryEntry, type EntryState } from "./agentconfig.ts"
import { codexHome } from "./codexhooks.ts"
import { antigravityFiles } from "./antigravity.ts"
import { grokFiles } from "./grok.ts"

/** the server's name in each agent's config. */
export const OUTSIDE_SERVER = "arcocode"

/** the agents arco can register itself with. */
export const OUTSIDE_AGENTS = ["claude", "codex", "opencode", "antigravity", "grok"] as const
export type OutsideAgent = (typeof OUTSIDE_AGENTS)[number]

export function isOutsideAgent(a: unknown): a is OutsideAgent {
  return OUTSIDE_AGENTS.includes(a as OutsideAgent)
}

/** one entry: which agent and account, the file, and how it stands. */
export interface OutsideEntry {
  agent: OutsideAgent
  /** the account whose config it is (Claude Code and Codex keep one per account); null where all share one. */
  account: string | null
  file: string
  state: EntryState
  changed: boolean
  error: string | null
}

/** Claude Code's own user config (its user-scope MCP servers): `.claude.json` in its config folder, else home. */
export function claudeUserConfig(profileDir: string | null): string {
  const dir = profileDir ?? process.env.CLAUDE_CONFIG_DIR
  return dir ? path.join(dir, ".claude.json") : path.join(os.homedir(), ".claude.json")
}

/** OpenCode's global config, shared by every OpenCode account (they differ only in data and state). */
export function opencodeUserConfig(): string {
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config")
  return path.join(base, "opencode", "opencode.json")
}

/** the command the entry runs: this arco, serving its tools for an outside agent. */
export function outsideArgv(selfArgv: string[]): string[] {
  return [...selfArgv, "mcp", "--outside"]
}

/** a wait for sessions can take as long as they do. */
const TOOL_TIMEOUT_SEC = 3600

interface Target {
  agent: OutsideAgent
  account: string | null
  file: string
  kind: "json" | "toml"
  /** where the entry goes: a key path (JSON) or a table name (TOML). */
  at: string[]
  value: Record<string, unknown>
}

function tomlLines(v: Record<string, unknown>): string[] {
  return Object.entries(v).map(([k, x]) =>
    Array.isArray(x) ? `${k} = [${x.map((s) => JSON.stringify(s)).join(", ")}]` : `${k} = ${JSON.stringify(x)}`,
  )
}

/** the files for one agent: Claude Code and Codex per account, the others one each. */
function targets(agent: OutsideAgent, accounts: AccountInfo[], selfArgv: string[]): Target[] {
  const [command, ...args] = outsideArgv(selfArgv)
  const mine = accounts.filter((a) => a.provider === agent && !a.gateway)
  // the user's own home first: an account without a profile folder of its own uses it.
  const homes = (dir: (a: AccountInfo) => string) => {
    const seen = new Map<string, string | null>()
    for (const a of mine) if (!seen.has(dir(a))) seen.set(dir(a), a.id)
    return seen
  }
  switch (agent) {
    case "claude": {
      const value = { type: "stdio", command: command!, args, env: {} }
      const found = homes((a) => claudeUserConfig(a.profileDir))
      if (!found.size) found.set(claudeUserConfig(null), null)
      return [...found].map(([file, account]) => ({
        agent,
        account,
        file,
        kind: "json",
        at: ["mcpServers", OUTSIDE_SERVER],
        value,
      }))
    }
    case "codex": {
      const value = { command: command!, args, startup_timeout_sec: 30, tool_timeout_sec: TOOL_TIMEOUT_SEC }
      const found = homes((a) => path.join(codexHome(a.profileDir), "config.toml"))
      if (!found.size) found.set(path.join(codexHome(null), "config.toml"), null)
      return [...found].map(([file, account]) => ({
        agent,
        account,
        file,
        kind: "toml",
        at: ["mcp_servers", OUTSIDE_SERVER],
        value,
      }))
    }
    case "opencode":
      return [
        {
          agent,
          account: null,
          file: opencodeUserConfig(),
          kind: "json",
          at: ["mcp", OUTSIDE_SERVER],
          value: { type: "local", command: [command!, ...args], enabled: true },
        },
      ]
    case "antigravity":
      return [
        {
          agent,
          account: null,
          file: antigravityFiles().mcp,
          kind: "json",
          at: ["mcpServers", OUTSIDE_SERVER],
          value: { command: command!, args, timeoutSeconds: TOOL_TIMEOUT_SEC },
        },
      ]
    case "grok":
      return [
        {
          agent,
          account: null,
          file: grokFiles().config,
          kind: "toml",
          at: ["mcp_servers", OUTSIDE_SERVER],
          value: { command: command!, args, startup_timeout_sec: 30, tool_timeout_sec: TOOL_TIMEOUT_SEC },
        },
      ]
  }
}

function stateOf(t: Target): OutsideEntry {
  const s = t.kind === "json" ? jsonKeyState(t.file, t.at, t.value) : tomlTableState(t.file, t.at, t.value)
  return { agent: t.agent, account: t.account, file: t.file, state: s.state, changed: false, error: s.error ?? null }
}

function write(t: Target, on: boolean): OutsideEntry {
  const r = tryEntry(t.file, () =>
    t.kind === "json"
      ? setJsonKey(t.file, t.at, on ? t.value : null)
      : setTomlTable(t.file, t.at.join("."), on ? tomlLines(t.value) : null),
  )
  return {
    agent: t.agent,
    account: t.account,
    file: t.file,
    state: r.ok ? (on ? "installed" : "missing") : "invalid",
    changed: r.changed,
    error: r.error,
  }
}

/** which agents a request means: the one named, else all of them. */
function agentsOf(agent: AgentKind | string | null | undefined): OutsideAgent[] {
  return agent ? [agent as OutsideAgent] : [...OUTSIDE_AGENTS]
}

export function outsideStatus(o: { agent?: string | null; accounts: AccountInfo[]; selfArgv: string[] }) {
  return agentsOf(o.agent).flatMap((a) => targets(a, o.accounts, o.selfArgv).map(stateOf))
}

export function installOutside(o: { agent?: string | null; accounts: AccountInfo[]; selfArgv: string[] }) {
  return agentsOf(o.agent).flatMap((a) => targets(a, o.accounts, o.selfArgv).map((t) => write(t, true)))
}

export function uninstallOutside(o: { agent?: string | null; accounts: AccountInfo[]; selfArgv: string[] }) {
  return agentsOf(o.agent).flatMap((a) => targets(a, o.accounts, o.selfArgv).map((t) => write(t, false)))
}
