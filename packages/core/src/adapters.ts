/**
 * Agent adapters: how to launch, resume, and observe each coding agent.
 *
 * Every agent runs as its real interactive TUI inside a PTY, so `arco open` gives the user the
 * exact tool they know. Status comes from the agent's own hook mechanism where one exists:
 *
 *   Claude Code  --settings <file> adds hooks (SessionStart, UserPromptSubmit, Stop, Notification)
 *                that call `arco hook claude <event>`. --session-id pre-assigns the id we resume.
 *   Codex        -c notify=[arco, hook, codex] reports agent-turn-complete with the thread id.
 *   OpenCode     --session <id> pre-assigns the id; status falls back to PTY activity for now.
 *   shell        a plain terminal in the session's worktree.
 */
import path from "node:path"
import { existsSync, readFileSync } from "node:fs"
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
    if (ctx.resumeId) argv.push("resume", ctx.resumeId)
    else if (ctx.prompt) argv.push(ctx.prompt)
    return { argv, env: {}, files: [] }
  },
  canResume: (s) => Boolean(s.agentSessionId),
}

const opencode: AgentAdapter = {
  kind: "opencode",
  label: "OpenCode",
  binary: "opencode",
  statusSource: "activity",
  preassignsId: true,
  launch(ctx) {
    const argv = ["opencode"]
    // A separate profile must not share the background service (and its credentials).
    if (ctx.account?.profileDir) argv.push("--standalone")
    const id = ctx.resumeId ?? ctx.newAgentSessionId
    if (id) argv.push("--session", id)
    if (!ctx.resumeId && ctx.prompt) argv.push("--prompt", ctx.prompt)
    return { argv, env: {}, files: [] }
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
