/**
 * one PTY process plus a headless terminal mirror.
 *
 * the mirror (xterm headless, the approach VS Code uses for terminal reconnection) parses every
 * byte the agent writes, so a client that attaches later gets the current screen, alternate
 * buffer, and modes in one serialized blob instead of a raw replay that may start mid-sequence.
 *
 * the daemon is also the session's terminal: what the agent asks the terminal (device attributes,
 * cursor position, modes, colours) is answered here, whether or not anyone is watching, and clients
 * leave those questions to it (replies.ts). on Windows that needs Microsoft's ConPTY (conpty.ts);
 * on Bun's built-in Windows console the console host answers and swallows queries itself, so the
 * daemon stays out of it there.
 */
import { type IBuffer, Terminal } from "@xterm/headless"
import { SerializeAddon } from "@xterm/addon-serialize"
import { appendFileSync, existsSync, renameSync, statSync } from "node:fs"
import { cleanInheritedEnv } from "../platform/paths.ts"
import { ConptyProcess, conptyFailed, conptyStatus, isLaunchError } from "./conpty.ts"
import { ColorQueries, type TerminalColors } from "./replies.ts"

const LOG_CAP = 8 * 1024 * 1024

export interface PtyOptions {
  argv: string[]
  cwd: string
  env: Record<string, string>
  cols: number
  rows: number
  logFile?: string
  /** the user's terminal colours, for answering colour queries; null while unknown. */
  colors?: () => TerminalColors | null
  onData: (data: Uint8Array) => void
  onExit: (code: number) => void
}

/** which PTY sessions get: Microsoft's ConPTY, Bun's built-in Windows console, or a POSIX pty. */
export function ptyBackend(): "conpty" | "windows-console" | "posix" {
  if (process.platform !== "win32") return "posix"
  return conptyStatus().available ? "conpty" : "windows-console"
}

/** whether the daemon answers terminal queries for its sessions (clients then leave them to it). */
export const answersQueries = () => ptyBackend() !== "windows-console"

interface Backend {
  write(data: Uint8Array | string): void
  resize(cols: number, rows: number): void
  kill(force: boolean): void
}

export class PtyProcess {
  /** set once the process runs (at once on Bun's PTY; ConPTY connects its pipes first). */
  pid: number | null = null
  /** resolves with the pid when the process runs; rejects when it couldn't be started. */
  readonly started: Promise<number>
  private backend: Backend | null = null
  private queued: (Uint8Array | string)[] = []
  private resizeTo: [number, number] | null = null
  private killWanted: boolean | null = null
  private exitedFlag = false
  private logBuf: Uint8Array[] = []
  private logTimer: ReturnType<typeof setInterval> | null = null
  private replies: { dispose(): void } | null = null
  private colorQueries = new ColorQueries()

  constructor(
    private mirror: Mirror,
    private opts: PtyOptions,
  ) {
    const env = { ...cleanInheritedEnv(process.env), ...opts.env, TERM: "xterm-256color", COLORTERM: "truecolor" }
    const backend = ptyBackend()
    if (backend !== "windows-console") {
      // the mirror's replies to the agent's queries go back to the agent (not those to a replayed past).
      this.replies = mirror.term.onData((reply) => {
        if (!mirror.replaying) this.write(reply)
      })
    }
    if (backend === "conpty") {
      const p = new ConptyProcess({
        ...opts,
        env,
        onData: (d) => this.handleData(d),
        onExit: (code) => this.handleExit(code),
      })
      this.started = p.start().then(
        (pid) => this.ready(pid, { write: (d) => p.write(d), resize: (c, r) => p.resize(c, r), kill: () => p.kill() }),
        (e) => {
          if (isLaunchError(e)) throw e
          // ConPTY itself is broken here: this session and later ones use Bun's console instead.
          conptyFailed((e as Error).message)
          this.replies?.dispose()
          this.replies = null
          return this.spawnBun(env)
        },
      )
    } else {
      this.started = Promise.resolve(this.spawnBun(env))
    }
    this.started.catch((e) => {
      mirror.write(`\r\n\x1b[31m[arco] could not start ${opts.argv[0]}: ${(e as Error).message}\x1b[0m\r\n`)
      this.handleExit(-1)
    })
    if (opts.logFile) this.logTimer = setInterval(() => this.flushLog(), 500)
  }

  /** whether the daemon answers this session's terminal queries (clients then leave them to it). */
  get answersQueries(): boolean {
    return this.replies !== null
  }

  /** Bun's own PTY: a POSIX pty, or on Windows the built-in console. */
  private spawnBun(env: Record<string, string>): number {
    const proc = Bun.spawn(this.opts.argv, {
      cwd: this.opts.cwd,
      env,
      terminal: { cols: this.opts.cols, rows: this.opts.rows, data: (_t, data) => this.handleData(data.slice()) },
    })
    proc.exited.then((code) => this.handleExit(code ?? -1))
    return this.ready(proc.pid, {
      write: (d) => proc.terminal?.write(d),
      resize: (c, r) => proc.terminal?.resize(c, r),
      kill: (force) => {
        try {
          proc.kill(force ? "SIGKILL" : "SIGTERM")
        } catch {}
        if (force) proc.terminal?.close()
        // an interactive shell ignores SIGTERM; a hangup, as when its terminal closes, ends it.
        else
          setTimeout(() => {
            if (proc.exitCode === null && proc.signalCode === null) {
              try {
                proc.kill("SIGHUP")
              } catch {}
            }
          }, 1500)
      },
    })
  }

  private ready(pid: number, backend: Backend): number {
    this.pid = pid
    this.backend = backend
    if (this.resizeTo) backend.resize(...this.resizeTo)
    for (const d of this.queued) backend.write(d)
    this.queued = []
    if (this.killWanted !== null) backend.kill(this.killWanted)
    return pid
  }

  private handleData(data: Uint8Array) {
    this.mirror.write(data)
    if (this.replies) {
      const answer = this.colorQueries.answer(data, this.opts.colors?.() ?? null)
      if (answer) this.write(answer)
    }
    if (this.opts.logFile) this.logBuf.push(data)
    this.opts.onData(data)
  }

  private handleExit(code: number) {
    if (this.exitedFlag) return
    this.exitedFlag = true
    this.replies?.dispose()
    this.flushLog()
    if (this.logTimer) clearInterval(this.logTimer)
    this.opts.onExit(code)
  }

  private flushLog() {
    const file = this.opts.logFile
    if (!file || this.logBuf.length === 0) return
    const chunks = this.logBuf
    this.logBuf = []
    try {
      if (existsSync(file) && statSync(file).size > LOG_CAP) renameSync(file, file + ".1")
      appendFileSync(file, Buffer.concat(chunks))
    } catch {
      // logging is best effort; the live stream and mirror are the source of truth.
    }
  }

  get exited() {
    return this.exitedFlag
  }

  write(data: Uint8Array | string) {
    if (this.exitedFlag) return
    if (this.backend) this.backend.write(data)
    else this.queued.push(data)
  }

  resize(cols: number, rows: number) {
    if (this.exitedFlag) return
    if (this.backend) this.backend.resize(cols, rows)
    else this.resizeTo = [cols, rows]
  }

  kill(force = false) {
    if (this.exitedFlag) return
    if (this.backend) this.backend.kill(force)
    else this.killWanted = force || Boolean(this.killWanted)
  }
}

/** the headless screen model for a session. outlives individual processes (setup, then agent). */
export class Mirror {
  readonly term: Terminal
  private serializer = new SerializeAddon()
  /**
   * how the program wants mouse reports encoded (DECSET 1005 utf8, 1006 SGR, 1015 urxvt, 1016 SGR
   * pixels), or null for the default. the serializer restores mouse tracking but not this, and a
   * view left on the default sends reports the program can't read: ConPTY, which asks for SGR,
   * passes the old `ESC [ M` reports on as typing.
   */
  private mouseEncoding: number | null = null

  constructor(cols: number, rows: number) {
    this.term = new Terminal({ cols, rows, scrollback: 2000, allowProposedApi: true })
    this.term.loadAddon(this.serializer as any)
    const note = (on: boolean) => (params: (number | number[])[]) => {
      for (const p of params) {
        const mode = Array.isArray(p) ? p[0] : p
        if (mode !== 1005 && mode !== 1006 && mode !== 1015 && mode !== 1016) continue
        if (on) this.mouseEncoding = mode
        else if (this.mouseEncoding === mode) this.mouseEncoding = null
      }
      return false // observe only: the emulator applies the mode as usual
    }
    this.term.parser.registerCsiHandler({ prefix: "?", final: "h" }, note(true))
    this.term.parser.registerCsiHandler({ prefix: "?", final: "l" }, note(false))
    this.term.parser.registerEscHandler({ final: "c" }, () => {
      this.mouseEncoding = null // full reset
      return false
    })
  }

  write(data: Uint8Array | string) {
    this.term.write(data)
  }

  /** replaying a past process's output: its queries were answered then, and none go to the next one. */
  replaying = false

  /** restore a screen from output an earlier process wrote (its last log). */
  replay(data: Uint8Array | string) {
    this.replaying = true
    this.term.write(data, () => (this.replaying = false))
  }

  resize(cols: number, rows: number) {
    if (cols > 0 && rows > 0 && (cols !== this.term.cols || rows !== this.term.rows)) this.term.resize(cols, rows)
  }

  /** wait for queued writes to be parsed, then serialize screen + recent scrollback + modes. */
  async snapshot(scrollback = 500): Promise<string> {
    await new Promise<void>((r) => this.term.write("", r))
    const t = this.term
    // xterm's serializer keeps an empty row before a wrapped one by writing dashes that wrap and then erasing them,
    // moving the cursor `CSI 0 C` / `CSI 0 D` where it means not to move. a terminal reads 0 as 1, so a dash
    // was left at the row's start. every escape in the snapshot is the serializer's own: those moves go.
    let s = this.serializer.serialize({ scrollback, excludeModes: true }).replace(/\x1b\[0[CD]/g, "")
    // the serializer puts the cursor back with relative moves counted from just past a full row, where a terminal
    // stops at the last column first: the cursor came out a column short. each buffer's cursor goes back by
    // position instead, the normal one's before the switch to the alternate screen (which saves it).
    if (t.buffer.active.type === "alternate") {
      const at = s.indexOf("\x1b[?1049h")
      if (at >= 0) s = s.slice(0, at) + cursorAt(t.buffer.normal, t.cols) + s.slice(at)
    }
    // modes before the cursor: turning on origin mode moves the cursor home.
    s += terminalModes(t) + cursorAt(t.buffer.active, t.cols, Boolean(t.modes.originMode))
    return this.mouseEncoding ? `${s}\x1b[?${this.mouseEncoding}h` : s
  }

  get bracketedPaste(): boolean {
    return Boolean(this.term.modes.bracketedPasteMode)
  }

  /** plain text of the visible screen, for status heuristics and previews. */
  screenText(): string {
    const buf = this.term.buffer.active
    const lines: string[] = []
    for (let y = 0; y < this.term.rows; y++) lines.push(buf.getLine(buf.viewportY + y)?.translateToString(true) ?? "")
    return lines.join("\n")
  }

  dispose() {
    this.term.dispose()
  }
}

/**
 * the escape that puts a terminal's cursor where this buffer's is. a cursor just past the last column (the next
 * character wraps) has no position to name: the serializer left it there when nothing moved it after the row was
 * written, so it stays as is, unless origin mode moved it home since.
 */
function cursorAt(b: IBuffer, cols: number, moved = false): string {
  if (b.cursorX >= cols && !moved) return ""
  return `\x1b[${b.cursorY + 1};${Math.min(b.cursorX, cols - 1) + 1}H`
}

/** the modes the serializer writes (excludeModes leaves them to this), in its order. */
function terminalModes(t: Terminal): string {
  const m = t.modes
  let s = ""
  if (m.applicationCursorKeysMode) s += "\x1b[?1h"
  if (m.applicationKeypadMode) s += "\x1b[?66h"
  if (m.bracketedPasteMode) s += "\x1b[?2004h"
  if (m.insertMode) s += "\x1b[4h"
  if (m.originMode) s += "\x1b[?6h"
  if (m.reverseWraparoundMode) s += "\x1b[?45h"
  if (m.sendFocusMode) s += "\x1b[?1004h"
  if (m.wraparoundMode === false) s += "\x1b[?7l"
  const mouse = { none: "", x10: "\x1b[?9h", vt200: "\x1b[?1000h", drag: "\x1b[?1002h", any: "\x1b[?1003h" }
  return s + (mouse[m.mouseTrackingMode] ?? "")
}
