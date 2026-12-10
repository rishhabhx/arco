import os from "node:os"
import path from "node:path"
import { existsSync, mkdirSync } from "node:fs"

/** root of all local arco state. override with ARCO_HOME. */
export function arcoHome(): string {
  return process.env.ARCO_HOME || path.join(os.homedir(), ".arco")
}

export const paths = {
  get home() {
    return arcoHome()
  },
  get db() {
    return path.join(arcoHome(), "arco.db")
  },
  get config() {
    return path.join(arcoHome(), "config.toml")
  },
  get logs() {
    return path.join(arcoHome(), "logs")
  },
  get daemonLog() {
    return path.join(arcoHome(), "logs", "daemon.log")
  },
  get pidFile() {
    return path.join(arcoHome(), "arcod.pid")
  },
  /** the arco agent's own folder: where it runs, with its instructions and notes. */
  get agent() {
    return path.join(arcoHome(), "agent")
  },
  /** conversations arco no longer lists (daemon/forgotten.ts). */
  get forgotten() {
    return path.join(arcoHome(), "forgotten.json")
  },
  sessionDir(sessionId: string) {
    return path.join(arcoHome(), "sessions", sessionId)
  },
  accountDir(provider: string, label: string) {
    return path.join(arcoHome(), "accounts", provider, label)
  },
}

/** the daemon's IPC endpoint: a named pipe on Windows, a unix socket elsewhere (spec/protocol.md, Transport). */
export function socketPath(): string {
  if (process.env.ARCO_SOCKET) return process.env.ARCO_SOCKET
  if (process.platform === "win32") return pipeName(os.userInfo().username, arcoHome())
  return path.join(arcoHome(), "arcod.sock")
}

/** the Windows pipe for a user and an arco home: one per home, so test daemons never meet the real one. */
export function pipeName(user: string, home: string): string {
  const h = Bun.hash(home).toString(16).slice(0, 8)
  return `\\\\.\\pipe\\arco-${user.replace(/[^A-Za-z0-9_-]/g, "_")}-${h}`
}

export function ensureDir(dir: string): string {
  mkdirSync(dir, { recursive: true })
  return dir
}

/**
 * the argv that re-invokes this arco build. agents' hooks and external terminals use it.
 * in a compiled binary that's just the executable; in dev it's bun + the CLI entry.
 */
export function selfCommand(): string[] {
  if (process.env.ARCO_SELF) return JSON.parse(process.env.ARCO_SELF)
  const main = Bun.main
  const compiled = main.includes("$bunfs") || main.includes("~BUN")
  if (compiled) return [process.execPath]
  const cliMain = path.resolve(import.meta.dir, "../../../cli/src/main.ts")
  return [process.execPath, cliMain]
}

/**
 * the argv agents' hooks run, followed by `hook <agent> <event>`: arco's own hook program (arco-hook, beside the
 * arco executable), which starts in a few milliseconds where arco takes tens, or arco itself when there is none.
 * ARCO_HOOK (a JSON argv) names another, as the tests do for a build of it.
 */
export function hookCommand(): string[] {
  if (process.env.ARCO_HOOK) return JSON.parse(process.env.ARCO_HOOK)
  const self = selfCommand()
  if (self.length === 1) {
    const hook = path.join(path.dirname(self[0]!), process.platform === "win32" ? "arco-hook.exe" : "arco-hook")
    if (existsSync(hook)) return [hook]
  }
  return self
}

/**
 * the command that runs the daemon in the foreground: `arco daemon run`, or another daemon build given as a JSON
 * argv in ARCO_DAEMON_COMMAND (the test suite runs against a daemon under development this way).
 */
export function daemonCommand(): string[] {
  if (process.env.ARCO_DAEMON_COMMAND) return JSON.parse(process.env.ARCO_DAEMON_COMMAND)
  return [...selfCommand(), "daemon", "run"]
}

/** quote one argv element for a POSIX-ish shell command string (also fine for cmd.exe paths). */
export function shellQuote(arg: string): string {
  if (/^[A-Za-z0-9_\-.,:/=@+]+$/.test(arg)) return arg
  return `"${arg.replace(/(["\\$`])/g, "\\$1")}"`
}

/** forward slashes keep Windows paths intact through bash (which Claude Code uses for hooks). */
export function portablePath(p: string): string {
  return process.platform === "win32" ? p.replace(/\\/g, "/") : p
}

/**
 * variables that tie a process to the session of whatever launched it: an agent's own session ids
 * and sockets, an editor's integrated-terminal hooks. inherited by arco's daemon, they make every
 * agent it starts look like a child of that session (Claude Code then saves no transcript, so the
 * conversation can't be resumed). user configuration (API keys, config dirs, model settings) stays.
 */
const INHERITED_SESSION_VARS = [
  /^CLAUDECODE$/,
  /^CLAUDE_PID$/,
  /^CLAUDE_EFFORT$/,
  /^CLAUDE_CODE_(CHILD_SESSION|CHILD_NOTES_DIR|SESSION_ID|SESSION_ATTENDED|MESSAGING_SOCKET|MESSAGING_TOKEN|ENTRYPOINT|EXECPATH|SSE_PORT)$/,
  /^CODEX_(THREAD_ID|SANDBOX.*|MANAGED_BY_.*)$/,
  /^OPENCODE(_PID|_SERVER.*|_CALLER|_SESSION_ID|_CLIENT|_PTY_HANDOFF|_TUI_CHANNEL|_ROUTE|_TERMINAL)?$/,
  /^ARCO_SESSION_ID$/,
  // a paired machine the user's shell points arco at: the daemon's agents and their hooks talk to this one.
  /^ARCO_HOST$/,
  /^VSCODE_/,
  /^TERM_PROGRAM(_VERSION)?$/,
  // colour switches describe the terminal arco was started from. a session's terminal is always a
  // full-colour terminal (TERM and COLORTERM are set for it), so agents draw their real colours.
  /^NO_COLOR$/,
  /^FORCE_COLOR$/,
  /^CLICOLOR(_FORCE)?$/,
]

/** set in a run arco makes for its own use (naming a task): arco's global hooks fired by it report nothing. */
export const HELPER_ENV = "ARCO_HELPER"

export function cleanInheritedEnv(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {}
  // Windows names are case-insensitive: Path and PATH side by side would leave a child to read
  // either. one entry per name, the last given, as in a ConPTY environment block.
  const spelled = new Map<string, string>()
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined || INHERITED_SESSION_VARS.some((re) => re.test(k))) continue
    // editor git prompts only work inside that editor's terminal.
    if (k === "GIT_ASKPASS" && /code/i.test(v)) continue
    if (process.platform === "win32") {
      const before = spelled.get(k.toUpperCase())
      if (before !== undefined) delete out[before]
      spelled.set(k.toUpperCase(), k)
    }
    out[k] = v
  }
  return out
}
