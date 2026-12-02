/**
 * Agent adapters: how to launch, resume, and observe each coding agent.
 *
 * Every agent runs as its real interactive TUI inside a PTY, so `arco open` gives the user the
 * exact tool they know. Status comes from the agent's own hook mechanism where one exists:
 *
 *   Claude Code  --settings <file> adds hooks (SessionStart, UserPromptSubmit, Stop, Notification)
 *                that call `arco hook claude <event>`. --session-id pre-assigns the id we resume.
 *   Codex        -c notify=[arco, hook, codex] reports agent-turn-complete with the thread id.
 *   OpenCode     --session <id> pre-assigns the id; a generated plugin reports status events.
 *   shell        a plain terminal in the session's worktree.
 */
import path from "node:path"
import os from "node:os"
import { existsSync, readFileSync } from "node:fs"
import { parse as parseToml } from "smol-toml"
import { portablePath, shellQuote } from "./paths.ts"
import type { AccountInfo, AgentKind, SessionInfo } from "./types.ts"

export interface LaunchContext {
  sessionId: string
  sessionDir: string
  cwd: string
  prompt: string | null
  /** Native agent session id to resume, if resuming. */
  resumeId: string | null
  /** Native id to assign to a new session (agents that accept one). */
  newAgentSessionId: string | null
  account: AccountInfo | null
  /** argv that runs `arco` (hooks append "hook <agent> <event>"). */
  selfArgv: string[]
  /** Model override for this session. */
  model: string | null
  /** Main repository, when the session is in one (for carrying over folder trust). */
  repoPath: string | null
}

export interface LaunchSpec {
  argv: string[]
  env: Record<string, string>
  files: { path: string; content: string }[]
}

export type StatusSource = "hooks" | "notify" | "activity" | "none"

export interface AgentAdapter {
  kind: AgentKind
  label: string
  binary: string
  /** Where status comes from, shown in the UI so users know how much to trust it. */
  statusSource: StatusSource
  /** Can we assign the native session id ourselves before launch? */
  preassignsId: boolean
  launch(ctx: LaunchContext): LaunchSpec
  canResume(s: SessionInfo): boolean
}

function hookCommand(selfArgv: string[], agent: string, event: string) {
  return [...selfArgv.map((a) => shellQuote(portablePath(a))), "hook", agent, event].join(" ")
}

const claude: AgentAdapter = {
  kind: "claude",
  label: "Claude Code",
  binary: "claude",
  statusSource: "hooks",
  preassignsId: true,
  launch(ctx) {
    const events = ["SessionStart", "UserPromptSubmit", "Stop", "Notification", "SessionEnd"]
    const hooks: Record<string, unknown> = {}
    for (const e of events) hooks[e] = [{ hooks: [{ type: "command", command: hookCommand(ctx.selfArgv, "claude", e), timeout: 10 }] }]
    const settingsPath = path.join(ctx.sessionDir, "claude-settings.json")
    const argv = ["claude", "--settings", settingsPath]
    if (ctx.model) argv.push("--model", ctx.model)
    if (ctx.resumeId) argv.push("--resume", ctx.resumeId)
    else {
      if (ctx.newAgentSessionId) argv.push("--session-id", ctx.newAgentSessionId)
      if (ctx.prompt) argv.push(ctx.prompt)
    }
    return { argv, env: {}, files: [{ path: settingsPath, content: JSON.stringify({ hooks }, null, 2) }] }
  },
  canResume: (s) => Boolean(s.agentSessionId),
}

/** TOML basic strings accept JSON string escapes, so JSON.stringify yields valid TOML. */
function tomlArray(items: string[]) {
  return `[${items.map((i) => JSON.stringify(i)).join(",")}]`
}

const codex: AgentAdapter = {
  kind: "codex",
  label: "Codex",
  binary: "codex",
  statusSource: "notify",
  preassignsId: false,
  launch(ctx) {
    const notify = tomlArray([...ctx.selfArgv, "hook", "codex", "notify"])
    const argv = ["codex", "-c", `notify=${notify}`]
    // A worktree of a repository the user already trusts gets the same trust, instead of a prompt
    // for every new worktree path.
    if (ctx.repoPath && !samePathLoose(ctx.repoPath, ctx.cwd) && codexTrusts(ctx.account?.profileDir ?? null, ctx.repoPath)) {
      argv.push("-c", `projects={ ${tomlLiteral(process.platform === "win32" ? ctx.cwd.toLowerCase() : ctx.cwd)} = { trust_level = "trusted" } }`)
    }
    if (ctx.model) argv.push("-m", ctx.model)
    if (ctx.resumeId) argv.push("resume", ctx.resumeId)
    else if (ctx.prompt) argv.push(ctx.prompt)
    return { argv, env: {}, files: [] }
  },
  canResume: (s) => Boolean(s.agentSessionId),
}

function samePathLoose(a: string, b: string) {
  return path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()
}

/** TOML literal string: no escapes needed, as long as the text has no single quote. */
function tomlLiteral(s: string) {
  return s.includes("'") ? JSON.stringify(s) : `'${s}'`
}

function codexTrusts(profileDir: string | null, repoPath: string): boolean {
  const home = profileDir ?? process.env.CODEX_HOME ?? path.join(os.homedir(), ".codex")
  const file = path.join(home, "config.toml")
  if (!existsSync(file)) return false
  try {
    const cfg = parseToml(readFileSync(file, "utf8")) as any
    for (const [p, v] of Object.entries<any>(cfg.projects ?? {})) if (v?.trust_level === "trusted" && samePathLoose(p, repoPath)) return true
  } catch {}
  return false
}

/**
 * OpenCode has no hook commands, but loads plugins from OPENCODE_CONFIG_DIR. This one forwards the
 * few events that matter for status to `arco hook opencode <event>`.
 */
const OPENCODE_PLUGIN = `// Generated by arco: reports session status to the arco daemon.
const WANTED = new Set(["session.status", "session.idle", "session.error", "session.created", "permission.asked", "permission.replied"])
export const ArcoStatus = async () => {
  let self = null
  try { self = JSON.parse(process.env.ARCO_SELF_ARGV || "null") } catch {}
  return {
    event: async ({ event }) => {
      if (!self || !event || !WANTED.has(event.type)) return
      try {
        Bun.spawn([...self, "hook", "opencode", event.type], {
          stdin: new Blob([JSON.stringify(event.properties ?? {})]),
          stdout: "ignore",
          stderr: "ignore",
          windowsHide: true,
        })
      } catch {}
    },
  }
}
`

const opencode: AgentAdapter = {
  kind: "opencode",
  label: "OpenCode",
  binary: "opencode",
  statusSource: "activity",
  preassignsId: true,
  launch(ctx) {
    // A private server per session: it gets this session's environment (plugin, model, account)
    // instead of the shared background service's.
    const argv = ["opencode", "--standalone"]
    const id = ctx.resumeId ?? ctx.newAgentSessionId
    if (id) argv.push("--session", id)
    if (!ctx.resumeId && ctx.prompt) argv.push("--prompt", ctx.prompt)
    const dir = path.join(ctx.sessionDir, "opencode")
    const env: Record<string, string> = { OPENCODE_CONFIG_DIR: dir, ARCO_SELF_ARGV: JSON.stringify(ctx.selfArgv) }
    if (ctx.model) env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ model: ctx.model })
    return {
      argv,
      env,
      files: [
        { path: path.join(dir, "plugins", "arco-status.js"), content: OPENCODE_PLUGIN },
        { path: path.join(dir, "plugin", "arco-status.js"), content: OPENCODE_PLUGIN },
      ],
    }
  },
  canResume: (s) => Boolean(s.agentSessionId),
}

const shell: AgentAdapter = {
  kind: "shell",
  label: "Shell",
  binary: process.platform === "win32" ? "powershell" : "sh",
  statusSource: "none",
  preassignsId: false,
  launch() {
    if (process.platform === "win32") {
      const pwsh = Bun.which("pwsh")
      return { argv: pwsh ? [pwsh, "-NoLogo"] : ["powershell.exe", "-NoLogo"], env: {}, files: [] }
    }
    return { argv: [process.env.SHELL || "/bin/sh", "-l"], env: {}, files: [] }
  },
  canResume: () => true,
}

export const ADAPTERS: Record<AgentKind, AgentAdapter> = { claude, codex, opencode, shell }

export function adapterFor(kind: AgentKind): AgentAdapter {
  const a = ADAPTERS[kind]
  if (!a) throw new Error(`Unknown agent ${kind}`)
  return a
}

/** Native session ids we assign up front: Claude wants a UUID; OpenCode accepts its own `ses_` style. */
export function newAgentSessionId(kind: AgentKind): string | null {
  if (kind === "claude") return crypto.randomUUID()
  if (kind === "opencode") return `ses_arco${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`
  return null
}

/**
 * Resolve argv[0] to something CreateProcess can run directly.
 * npm installs `.cmd` shims on Windows; running those through cmd.exe would re-parse the prompt
 * argument, so we read the shim and launch its target (an .exe, or node + script).
 */
export function resolveArgv(argv: string[]): string[] {
  const [cmd, ...rest] = argv
  if (!cmd) throw new Error("empty argv")
  if (path.isAbsolute(cmd) && !/\.(cmd|bat)$/i.test(cmd)) return argv
  const found = Bun.which(cmd)
  if (!found) throw Object.assign(new Error(`${cmd} is not installed or not on PATH`), { reason: "agent_not_found" })
  if (process.platform !== "win32" || !/\.(cmd|bat)$/i.test(found)) return [found, ...rest]
  const shim = readFileSync(found, "utf8")
  const dp0 = path.dirname(found)
  const targets = [...shim.matchAll(/"%dp0%\\([^"]+)"/g)].map((m) => path.join(dp0, m[1]!))
  const exe = targets.find((t) => /\.exe$/i.test(t) && !/node\.exe$/i.test(t) && existsSync(t))
  if (exe) return [exe, ...rest]
  const script = targets.find((t) => /\.(c|m)?js$/i.test(t) && existsSync(t))
  if (script) {
    const localNode = path.join(dp0, "node.exe")
    const node = existsSync(localNode) ? localNode : Bun.which("node")
    if (node) return [node, script, ...rest]
  }
  throw Object.assign(new Error(`Could not resolve the npm shim ${found}`), { reason: "agent_not_found" })
}

export async function detectAgents(): Promise<Record<AgentKind, { installed: boolean; path: string | null }>> {
  const out = {} as Record<AgentKind, { installed: boolean; path: string | null }>
  for (const kind of Object.keys(ADAPTERS) as AgentKind[]) {
    const bin = ADAPTERS[kind].binary
    const p = kind === "shell" ? "builtin" : Bun.which(bin)
    out[kind] = { installed: Boolean(p), path: p }
  }
  return out
}
