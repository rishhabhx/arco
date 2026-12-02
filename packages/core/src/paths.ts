import os from "node:os"
import path from "node:path"
import { mkdirSync } from "node:fs"

/** Root of all local arco state. Override with ARCO_HOME. */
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
  sessionDir(sessionId: string) {
    return path.join(arcoHome(), "sessions", sessionId)
  },
  accountDir(provider: string, label: string) {
    return path.join(arcoHome(), "accounts", provider, label)
  },
}

/** The daemon's IPC endpoint: a named pipe on Windows, a unix socket elsewhere. */
export function socketPath(): string {
  if (process.env.ARCO_SOCKET) return process.env.ARCO_SOCKET
  if (process.platform === "win32") {
    const user = os.userInfo().username.replace(/[^A-Za-z0-9_-]/g, "_")
    const h = Bun.hash(arcoHome()).toString(16).slice(0, 8)
    return `\\\\.\\pipe\\arco-${user}-${h}`
  }
  return path.join(arcoHome(), "arcod.sock")
}

export function ensureDir(dir: string): string {
  mkdirSync(dir, { recursive: true })
  return dir
}

/**
 * The argv that re-invokes this arco build. Agents' hooks and external terminals use it.
 * In a compiled binary that's just the executable; in dev it's bun + the CLI entry.
 */
export function selfCommand(): string[] {
  if (process.env.ARCO_SELF) return JSON.parse(process.env.ARCO_SELF)
  const main = Bun.main
  const compiled = main.includes("$bunfs") || main.includes("~BUN")
  if (compiled) return [process.execPath]
  const cliMain = path.resolve(import.meta.dir, "../../cli/src/main.ts")
  return [process.execPath, cliMain]
}

/** Quote one argv element for a POSIX-ish shell command string (also fine for cmd.exe paths). */
export function shellQuote(arg: string): string {
  if (/^[A-Za-z0-9_\-.,:/=@+]+$/.test(arg)) return arg
  return `"${arg.replace(/(["\\$`])/g, "\\$1")}"`
}

/** Forward slashes keep Windows paths intact through bash (which Claude Code uses for hooks). */
export function portablePath(p: string): string {
  return process.platform === "win32" ? p.replace(/\\/g, "/") : p
}
