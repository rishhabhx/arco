/**
 * agent adapters: how to launch, resume, and observe each coding agent.
 *
 * every agent runs as its real interactive TUI inside a PTY, so `arco open` gives the user the
 * exact tool they know. status comes from the agent's own hook mechanism where one exists:
 *
 *   Claude Code  --settings <file> adds hooks (SessionStart, UserPromptSubmit, Stop, Notification)
 *                that call `arco hook claude <event>`. --session-id pre-assigns the id we resume.
 *   Codex        -c notify=[arco, hook, codex] reports agent-turn-complete with the thread id; once
 *                the account trusts them, -c hooks.* add Codex's own hooks (codexhooks.ts).
 *   OpenCode     --session <id> pre-assigns the id (it creates the session if it doesn't exist);
 *                status comes from OpenCode's own database (busy/idle times), read by the watcher.
 *   Antigravity  hooks from arco's entry in agy's global hooks file (antigravity.ts): the first
 *                hook gives the conversation id we resume with --conversation.
 *   Grok Build   hooks from arco's own file in ~/.grok/hooks (grok.ts); --session-id pre-assigns
 *                the id we resume with --resume.
 *   fx           no hooks: it runs over ACP (`fx acp`, through arco acp-bridge) unless a session asks
 *                for its terminal UI, which then has status from screen activity only.
 *   shell        a plain terminal in the session's worktree.
 */
import path from "node:path"
import { existsSync, readFileSync } from "node:fs"
import { parse as parseToml } from "smol-toml"
import { portablePath, shellQuote } from "../platform/paths.ts"
import type { AccountInfo, AgentKind, SessionInfo } from "../types.ts"
import type { SubagentRole } from "../coordination/subagents.ts"
import { antigravityAutoMode, antigravitySessionSettings, ensureAntigravitySetup } from "./antigravity.ts"
import { ensureGrokSetup } from "./grok.ts"
import { codexGatewayArgs, GATEWAYS, opencodeGatewayModel } from "../accounts/gateways.ts"
import { codexHome, codexHookArgs, codexHooksTrust } from "./codexhooks.ts"
import { linkGlobalSkillsInto } from "../skills/skills.ts"
import { checkoutRoot, claudeSkillsView, codexMcpArgs, opencodeMcp, readProjectMcp } from "../skills/projectsetup.ts"

export interface LaunchContext {
  sessionId: string
  sessionDir: string
  cwd: string
  prompt: string | null
  /** native agent session id to resume, if resuming. */
  resumeId: string | null
  /** native id to assign to a new session (agents that accept one). */
  newAgentSessionId: string | null
  account: AccountInfo | null
  /** argv that runs `arco` (its MCP server, terminals). */
  selfArgv: string[]
  /** argv agents' hooks run, followed by "hook <agent> <event>": arco-hook, or `arco` itself (`hookCommand`). */
  hookArgv: string[]
  /** model override for this session. */
  model: string | null
  /** effort override (Claude --effort, Codex model_reasoning_effort); null: the agent's default. */
  effort: string | null
  /** main repository, when the session is in one (for carrying over folder trust). */
  repoPath: string | null
  /** folders it works with besides its own: the folder a task across several repositories is in (its notes, documents). */
  addDirs?: string[]
  /** a sub-agent's role: research agents get no file-editing tools. */
  role?: SubagentRole | null
  /**
   * the arco tools (arco mcp) this agent gets, with the environment they need. `allow`: the tools it may call without
   * asking the user, where the agent asks per tool (Claude Code); none given: all of them.
   */
  mcp?: { argv: string[]; env: Record<string, string>; allow?: string[] } | null
}

export interface LaunchSpec {
  argv: string[]
  env: Record<string, string>
  files: { path: string; content: string }[]
  /** shown in the session's terminal before the agent starts (something arco couldn't set up). */
  notes?: string[]
}

export type StatusSource = "hooks" | "notify" | "activity" | "none"

export interface AgentAdapter {
  kind: AgentKind
  label: string
  binary: string
  /** where status comes from, shown in the UI so users know how much to trust it. */
  statusSource: StatusSource
  /** can we assign the native session id ourselves before launch? */
  preassignsId: boolean
  /** "acp": run over ACP unless a session asks for the terminal UI (agents without hooks). */
  defaultTransport?: "tui" | "acp"
  launch(ctx: LaunchContext): LaunchSpec
  canResume(s: SessionInfo): boolean
}

/** which arco tools a global MCP entry (agy's, grok's) serves this session: the arco agent's, when it is that. */
function toolSet(ctx: LaunchContext): Record<string, string> {
  const set = ctx.mcp?.env.ARCO_MCP_TOOLS
  return set ? { ARCO_MCP_TOOLS: set } : {}
}

function hookLine(hookArgv: string[], agent: string, event: string) {
  return [...hookArgv.map((a) => shellQuote(portablePath(a))), "hook", agent, event].join(" ")
}

const claude: AgentAdapter = {
  kind: "claude",
  label: "Claude Code",
  binary: "claude",
  statusSource: "hooks",
  preassignsId: true,
  launch(ctx) {
    // StopFailure (instead of Stop, on an API error) and Interrupt (a turn cut short) are newer; a
    // Claude Code that doesn't know an event ignores its entry.
    const events = [
      "SessionStart",
      "UserPromptSubmit",
      "Stop",
      "StopFailure",
      "Interrupt",
      "Notification",
      "SessionEnd",
    ]
    const hooks: Record<string, unknown> = {}
    for (const e of events)
      hooks[e] = [{ hooks: [{ type: "command", command: hookLine(ctx.hookArgv, "claude", e), timeout: 10 }] }]
    // an account's own profile gets the machine's skills linked, any added since (by any tool).
    if (ctx.account?.profileDir) linkGlobalSkillsInto(ctx.account.profileDir)
    const settingsPath = path.join(ctx.sessionDir, "claude-settings.json")
    // the project's skills it wouldn't find in this checkout (git on Windows keeps no links): given
    // as an added folder. --add-dir takes several values, so a flag must follow it.
    const view = claudeSkillsView(ctx.cwd, ctx.sessionDir)
    const added = [...(view ? [view] : []), ...(ctx.addDirs ?? [])]
    const argv = ["claude", ...added.flatMap((d) => ["--add-dir", d]), "--settings", settingsPath]
    const files: LaunchSpec["files"] = []
    const permissions: Record<string, string[]> = {}
    if (ctx.mcp) {
      const [command, ...args] = ctx.mcp.argv
      const mcpPath = path.join(ctx.sessionDir, "arco-mcp.json")
      files.push({
        path: mcpPath,
        content: JSON.stringify(
          { mcpServers: { arco: { type: "stdio", command, args, env: ctx.mcp.env, timeout: 3_600_000 } } },
          null,
          2,
        ),
      })
      argv.push("--mcp-config", mcpPath)
      permissions.allow = ctx.mcp.allow ? ctx.mcp.allow.map((t) => `mcp__arco__${t}`) : ["mcp__arco"]
    }
    if (ctx.role === "research") permissions.deny = ["Edit", "Write", "NotebookEdit"]
    if (ctx.role === "build") argv.push("--permission-mode", "acceptEdits")
    if (ctx.model) argv.push("--model", ctx.model)
    if (ctx.effort) argv.push("--effort", ctx.effort)
    if (ctx.resumeId) argv.push("--resume", ctx.resumeId)
    else {
      if (ctx.newAgentSessionId) argv.push("--session-id", ctx.newAgentSessionId)
      if (ctx.prompt) argv.push(ctx.prompt)
    }
    files.push({
      path: settingsPath,
      content: JSON.stringify({ hooks, ...(Object.keys(permissions).length ? { permissions } : {}) }, null, 2),
    })
    return { argv, env: {}, files }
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
    const notify = tomlArray([...ctx.hookArgv, "hook", "codex", "notify"])
    // background sessions have nobody to answer an update prompt, and Enter on it runs a global
    // npm install; users update Codex from their own terminal.
    const argv = ["codex", "-c", `notify=${notify}`, "-c", "check_for_update_on_startup=false"]
    // a gateway account's models come from the gateway, with the key from the variable arco sets.
    if (ctx.account?.gateway) argv.push(...codexGatewayArgs(ctx.account.gateway))
    // Codex's hooks, only where they're trusted: untrusted, Codex would stop on its review first.
    if (codexHooksTrust(codexHome(ctx.account?.profileDir ?? null), ctx.hookArgv).state === "trusted")
      argv.push(...codexHookArgs(ctx.hookArgv))
    // a worktree of a repository the user already trusts gets the same trust, instead of a prompt
    // for every new worktree path. so does a sub-agent: its parent already works in that checkout.
    const trusted =
      ctx.repoPath &&
      !samePathLoose(ctx.repoPath, ctx.cwd) &&
      codexTrusts(ctx.account?.profileDir ?? null, ctx.repoPath)
    if (trusted || ctx.role) {
      argv.push(
        "-c",
        `projects={ ${tomlLiteral(process.platform === "win32" ? ctx.cwd.toLowerCase() : ctx.cwd)} = { trust_level = "trusted" } }`,
      )
    }
    if (ctx.model) argv.push("-m", ctx.model)
    if (ctx.effort) argv.push("-c", `model_reasoning_effort=${JSON.stringify(ctx.effort)}`)
    if (ctx.mcp) {
      const [command, ...args] = ctx.mcp.argv
      const k = "mcp_servers.arco"
      argv.push("-c", `${k}.command=${JSON.stringify(command)}`, "-c", `${k}.args=${tomlArray(args)}`)
      for (const [name, value] of Object.entries(ctx.mcp.env))
        argv.push("-c", `${k}.env.${name}=${JSON.stringify(value)}`)
      argv.push(
        "-c",
        `${k}.tool_timeout_sec=3600`,
        "-c",
        `${k}.startup_timeout_sec=30`,
        "-c",
        `${k}.default_tools_approval_mode="approve"`,
      )
    }
    if (ctx.role === "research") argv.push("-s", "read-only")
    // the project's MCP servers (.mcp.json), which Codex doesn't read itself.
    const notes: string[] = []
    const root = checkoutRoot(ctx.cwd)
    if (root) {
      const servers = codexMcpArgs(readProjectMcp(root).servers)
      argv.push(...servers.args)
      for (const s of servers.skipped)
        notes.push(`MCP server ${s.name} from .mcp.json not given to Codex: ${s.reason}.`)
    }
    if (ctx.resumeId) argv.push("resume", ctx.resumeId)
    else if (ctx.prompt) argv.push(ctx.prompt)
    return { argv, env: {}, files: [], notes }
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

export function codexTrusts(profileDir: string | null, repoPath: string): boolean {
  const file = path.join(codexHome(profileDir), "config.toml")
  if (!existsSync(file)) return false
  try {
    const cfg = parseToml(readFileSync(file, "utf8")) as any
    for (const [p, v] of Object.entries<any>(cfg.projects ?? {}))
      if (v?.trust_level === "trusted" && samePathLoose(p, repoPath)) return true
  } catch {}
  return false
}

const opencode: AgentAdapter = {
  kind: "opencode",
  label: "OpenCode",
  binary: "opencode",
  statusSource: "activity",
  preassignsId: true,
  launch(ctx) {
    // a private server per session: it gets this session's environment (model, account) instead
    // of the shared background service's.
    const argv = ["opencode", "--standalone"]
    const id = ctx.resumeId ?? ctx.newAgentSessionId
    if (id) argv.push("--session", id)
    if (!ctx.resumeId && ctx.prompt) argv.push("--prompt", ctx.prompt)
    const env: Record<string, string> = {}
    const config: Record<string, unknown> = {}
    const gw = ctx.account?.gateway ?? null
    const notes: string[] = []
    if (ctx.model) config.model = gw ? opencodeGatewayModel(gw, ctx.model) : ctx.model
    else if (gw && !ctx.resumeId) {
      // which of the gateway's models to use is the user's call: OpenCode picks its own default.
      notes.push(
        `No model given: OpenCode picks its default. Give one as ${GATEWAYS[gw].opencodeProvider}/<model> to use ${GATEWAYS[gw].label}.`,
      )
    }
    // the project's MCP servers (.mcp.json), and arco's own tools.
    const root = checkoutRoot(ctx.cwd)
    const project = root ? opencodeMcp(readProjectMcp(root).servers) : { mcp: {}, skipped: [] }
    for (const s of project.skipped)
      notes.push(`MCP server ${s.name} from .mcp.json not given to OpenCode: ${s.reason}.`)
    const mcp: Record<string, unknown> = { ...project.mcp }
    if (ctx.mcp) mcp.arco = { type: "local", command: ctx.mcp.argv, environment: ctx.mcp.env, enabled: true }
    if (Object.keys(mcp).length) config.mcp = mcp
    if (ctx.role === "research") config.permission = { edit: "deny" }
    if (Object.keys(config).length) env.OPENCODE_CONFIG_CONTENT = JSON.stringify(config)
    return { argv, env, files: [], notes }
  },
  canResume: (s) => Boolean(s.agentSessionId),
}

const antigravity: AgentAdapter = {
  kind: "antigravity",
  label: "Antigravity",
  binary: "agy",
  statusSource: "hooks",
  preassignsId: false,
  launch(ctx) {
    const notes: string[] = []
    const setup = ensureAntigravitySetup(ctx.selfArgv, ctx.hookArgv)
    if (!setup.hooks.ok) notes.push(`No status from hooks: ${setup.hooks.error}`)
    if (ctx.mcp && !setup.mcp.ok) notes.push(`No arco tools: ${setup.mcp.error}`)
    const argv = ["agy"]
    const files: LaunchSpec["files"] = []
    const settings = antigravitySessionSettings({
      cwd: ctx.cwd,
      repoPath: ctx.repoPath,
      role: ctx.role ?? null,
      tools: Boolean(ctx.mcp),
    })
    if (settings) {
      const file = path.join(ctx.sessionDir, "agy-settings.json")
      files.push({ path: file, content: JSON.stringify(settings, null, 2) })
      argv.push("--settings", file)
    }
    if (ctx.model) argv.push("--model", ctx.model)
    if (ctx.effort) argv.push("--effort", ctx.effort)
    // research sub-agents can't write files (settings above); build ones don't ask before editing.
    // agy's own auto mode already edits without asking and runs safe commands, which accept-edits
    // would ask about one by one, so a build sub-agent keeps it unless the user chose another mode.
    if (ctx.role === "build" && !antigravityAutoMode()) argv.push("--mode", "accept-edits")
    if (ctx.resumeId) argv.push("--conversation", ctx.resumeId)
    else if (ctx.prompt) argv.push("-i", ctx.prompt)
    // the arco tools come from the global MCP entry; this says whether this session may use them, and which.
    return { argv, env: { ARCO_TOOLS: ctx.mcp ? "1" : "0", ...toolSet(ctx) }, files, notes }
  },
  canResume: (s) => Boolean(s.agentSessionId),
}

const grok: AgentAdapter = {
  kind: "grok",
  label: "Grok Build",
  binary: "grok",
  statusSource: "hooks",
  preassignsId: true,
  launch(ctx) {
    const notes: string[] = []
    const setup = ensureGrokSetup(ctx.selfArgv, ctx.hookArgv)
    if (!setup.hooks.ok) notes.push(`No status from hooks: ${setup.hooks.error}`)
    if (ctx.mcp && !setup.mcp.ok) notes.push(`No arco tools: ${setup.mcp.error}`)
    const argv = ["grok"]
    if (ctx.model) argv.push("--model", ctx.model)
    if (ctx.effort) argv.push("--effort", ctx.effort)
    if (ctx.role === "research") argv.push("--sandbox", "read-only")
    // its auto-review can't judge MCP tools and asks about each call; arco's own are allowed.
    if (ctx.mcp) argv.push("--allow", "MCPTool(arco__*)")
    if (ctx.resumeId) argv.push("--resume", ctx.resumeId)
    else {
      if (ctx.newAgentSessionId) argv.push("--session-id", ctx.newAgentSessionId)
      if (ctx.prompt) argv.push(ctx.prompt)
    }
    // grok asks for folder trust per repository (a worktree counts as its main checkout, so one
    // grant covers arco's worktrees). a sub-agent works where its parent already does: it skips the
    // question for this run only, instead of a prompt nobody may be watching.
    const env: Record<string, string> = { ARCO_TOOLS: ctx.mcp ? "1" : "0", ...toolSet(ctx) }
    if (ctx.role) env.GROK_FOLDER_TRUST = "0"
    return { argv, env, files: [], notes }
  },
  canResume: (s) => Boolean(s.agentSessionId),
}

const fx: AgentAdapter = {
  kind: "fx",
  label: "fx",
  binary: "fx",
  statusSource: "activity",
  preassignsId: false,
  defaultTransport: "acp",
  launch(ctx) {
    const argv = ["fx"]
    if (ctx.resumeId) argv.push("resume", ctx.resumeId)
    return {
      argv,
      env: {},
      files: [],
      notes:
        ctx.prompt && !ctx.resumeId
          ? ["fx's own terminal UI takes no starting prompt; type it in (ACP sessions take it)."]
          : [],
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

export const ADAPTERS: Record<AgentKind, AgentAdapter> = { claude, codex, opencode, antigravity, grok, fx, shell }

export function adapterFor(kind: AgentKind): AgentAdapter {
  const a = ADAPTERS[kind]
  if (!a) throw new Error(`Unknown agent ${kind}`)
  return a
}

/** native session ids we assign up front: Claude wants a UUID; OpenCode accepts its own `ses_` style. */
export function newAgentSessionId(kind: AgentKind): string | null {
  if (kind === "claude" || kind === "grok") return crypto.randomUUID()
  if (kind === "opencode") return `ses_arco${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`
  return null
}

/**
 * resolve argv[0] to something CreateProcess can run directly.
 * npm installs `.cmd` shims on Windows; running those through cmd.exe would re-parse the prompt
 * argument, so we read the shim and launch its target (an .exe, or node + script).
 */
export function resolveArgv(argv: string[]): string[] {
  const [cmd, ...rest] = argv
  if (!cmd) throw new Error("empty argv")
  if (path.isAbsolute(cmd) && !/\.(cmd|bat)$/i.test(cmd)) return argv
  const found = whichFresh(cmd)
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

/**
 * find a command on PATH. on Windows the daemon's PATH is the one it started with, so an agent
 * installed since (winget and installers add to the user's PATH) is looked up again on the PATH
 * Windows has now, read from the registry. ARCO_FRESH_PATH=0 keeps to the PATH given (tests set it,
 * so an agent installed on the machine never stands in for a missing one).
 */
export function whichFresh(cmd: string): string | null {
  const found = Bun.which(cmd)
  if (found || process.platform !== "win32" || process.env.ARCO_FRESH_PATH === "0") return found
  const fresh = currentWindowsPath()
  return fresh ? Bun.which(cmd, { PATH: fresh }) : null
}

let pathCache: { at: number; value: string | null } | null = null

function currentWindowsPath(): string | null {
  if (pathCache && Date.now() - pathCache.at < 10_000) return pathCache.value
  const keys = ["HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment", "HKCU\\Environment"]
  const parts: string[] = []
  for (const key of keys) {
    try {
      const r = Bun.spawnSync(["reg", "query", key, "/v", "Path"], {
        stdout: "pipe",
        stderr: "ignore",
        windowsHide: true,
      })
      const m = /^\s*Path\s+REG_(?:EXPAND_)?SZ\s+(.*)$/im.exec(r.stdout.toString())
      if (m) parts.push(m[1]!.trim().replace(/%([^%]+)%/g, (all, name: string) => process.env[name] ?? all))
    } catch {}
  }
  const value = parts.length ? [process.env.PATH ?? "", ...parts].join(";") : null
  pathCache = { at: Date.now(), value }
  return value
}

export async function detectAgents(): Promise<Record<AgentKind, { installed: boolean; path: string | null }>> {
  const out = {} as Record<AgentKind, { installed: boolean; path: string | null }>
  for (const kind of Object.keys(ADAPTERS) as AgentKind[]) {
    const bin = ADAPTERS[kind].binary
    const p = kind === "shell" ? "builtin" : whichFresh(bin)
    out[kind] = { installed: Boolean(p), path: p }
  }
  return out
}
