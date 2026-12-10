/**
 * a test file's own arco: a temporary folder with its own home, daemon socket and agent record
 * stores, so a test never meets this machine's arco, its daemon or its agents; the CLI run in it;
 * and stand-in agents put on its PATH.
 */
import path from "node:path"
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { envWithBin } from "./env.ts"

/** the CLI, run from source. */
export const MAIN = path.resolve(import.meta.dir, "../src/main.ts")
const win = process.platform === "win32"

export interface EnvOptions {
  /** a folder of stand-in agents to put first on PATH. */
  bin?: string
  /** let the daemon watch agent records (off by default: tests that need it say so). */
  watch?: boolean
  /** variables of the test's own, added last. */
  extra?: Record<string, string>
}

/** every variable an isolated arco is given, known to be there. */
export type IsolatedEnv = Record<string, string> &
  Record<
    | "ARCO_HOME"
    | "ARCO_AGENTS_DIR"
    | "ARCO_GEMINI_HOME"
    | "ARCO_SOCKET"
    | "ARCO_SELF"
    | "CLAUDE_CONFIG_DIR"
    | "CODEX_HOME"
    | "XDG_DATA_HOME",
    string
  >

/** an environment where everything arco keeps, and every agent store it reads, is under tmp. */
export function isolatedEnv(tmp: string, name: string, opts: EnvOptions = {}): IsolatedEnv {
  const env: IsolatedEnv = {
    ...(opts.bin ? envWithBin(opts.bin) : (process.env as Record<string, string>)),
    ARCO_HOME: path.join(tmp, "home"),
    // skills of the machine's own stay out of it (Claude launches link them).
    ARCO_AGENTS_DIR: path.join(tmp, "agents"),
    ARCO_GEMINI_HOME: path.join(tmp, "gemini"),
    ARCO_SOCKET: win ? `\\\\.\\pipe\\arco-${name}-${process.pid}` : path.join(tmp, "s.sock"),
    ARCO_SELF: JSON.stringify([process.execPath, MAIN]),
    CLAUDE_CONFIG_DIR: path.join(tmp, "claude"),
    CODEX_HOME: path.join(tmp, "codex"),
    XDG_DATA_HOME: path.join(tmp, "xdg"),
    ...(opts.watch ? {} : { ARCO_WATCH: "0" }),
    // no agent is asked about its account (daemon/probes.ts).
    ARCO_PROBE: "0",
    ...opts.extra,
  }
  delete env.ARCO_SESSION_ID
  return env
}

/** the error arco reported: its last line of stderr as JSON, or the text itself (a crash prints a trace). */
function reported(err: string): any {
  const last = err.trim().split("\n").pop()
  if (!last) return null
  try {
    return JSON.parse(last)
  } catch {
    return err.trim()
  }
}

export interface CliResult {
  code: number
  /** the JSON document it printed, or null. */
  out: any
  /** the error it reported (the last line of stderr as JSON, or the text if it isn't), or null. */
  err: any
}

/** the CLI with --json, in env, from the folder cwd() says. */
export function cli(env: Record<string, string>, cwd: () => string) {
  // the daemon went away under a command: the end of its log says why (CI shows nothing else of it).
  const daemonTail = (err: any) => {
    if (err?.reason !== "daemon_gone") return ""
    const file = path.join(env.ARCO_HOME ?? "", "logs", "daemon.log")
    if (!existsSync(file)) return "\n(no daemon log)"
    return `\n--- daemon log, last lines ---\n${readFileSync(file, "utf8").trim().split("\n").slice(-40).join("\n")}`
  }
  const run = async (...args: string[]): Promise<CliResult> => {
    const p = Bun.spawn([process.execPath, MAIN, ...args, "--json"], {
      env,
      cwd: cwd(),
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
    })
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
    return { code, out: out.trim() ? JSON.parse(out) : null, err: reported(err) }
  }
  /** the JSON a command printed; throws if it didn't succeed. */
  const arco = async (...args: string[]) => {
    const r = await run(...args)
    if (r.code !== 0)
      throw new Error(`arco ${args.join(" ")} exited ${r.code}: ${JSON.stringify(r.err)}${daemonTail(r.err)}`)
    return r.out
  }
  return { run, arco }
}

/**
 * puts a stand-in agent (fakes/<script>) in bin as `command`: on Windows behind a .cmd written the
 * way npm writes its shims (which arco runs without cmd.exe), elsewhere behind a shell script.
 */
export function installFake(bin: string, command: string, script: string) {
  mkdirSync(bin, { recursive: true })
  copyFileSync(path.join(import.meta.dir, "fakes", script), path.join(bin, script))
  // shaped like npm's shims (SET dp0), which arco reads to run node directly; cmd runs it too.
  if (win)
    writeFileSync(
      path.join(bin, `${command}.cmd`),
      `@ECHO off\r\nSETLOCAL\r\nSET dp0=%~dp0\r\nnode "%dp0%\\${script}" %*\r\n`,
    )
  else {
    writeFileSync(path.join(bin, command), `#!/bin/sh\nexec node "${path.join(bin, script)}" "$@"\n`)
    chmodSync(path.join(bin, command), 0o755)
  }
}
