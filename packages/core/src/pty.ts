/**
 * One PTY process plus a headless terminal mirror.
 *
 * The mirror (xterm headless, the approach VS Code uses for terminal reconnection) parses every
 * byte the agent writes, so a client that attaches later gets the current screen, alternate
 * buffer, and modes in one serialized blob instead of a raw replay that may start mid-sequence.
 */
import { Terminal } from "@xterm/headless"
import { SerializeAddon } from "@xterm/addon-serialize"
import { appendFileSync, existsSync, renameSync, statSync } from "node:fs"
import type { Subprocess } from "bun"
import { cleanInheritedEnv } from "./paths.ts"

const LOG_CAP = 8 * 1024 * 1024

export interface PtyOptions {
  argv: string[]
  cwd: string
  env: Record<string, string>
  cols: number
  rows: number
  logFile?: string
  onData: (data: Uint8Array) => void
  onExit: (code: number) => void
}

export class PtyProcess {
  readonly proc: Subprocess
  readonly pid: number
  private exitedFlag = false
  private logBuf: Uint8Array[] = []
  private logTimer: ReturnType<typeof setInterval> | null = null

  constructor(
    private mirror: Mirror,
    private opts: PtyOptions,
  ) {
    this.proc = Bun.spawn(opts.argv, {
      cwd: opts.cwd,
      env: { ...cleanInheritedEnv(process.env), ...opts.env, TERM: "xterm-256color", COLORTERM: "truecolor" },
      terminal: {
        cols: opts.cols,
        rows: opts.rows,
        data: (_t, data) => this.handleData(data),
      },
    })
    this.pid = this.proc.pid
    if (opts.logFile) this.logTimer = setInterval(() => this.flushLog(), 500)
    this.proc.exited.then((code) => {
      this.exitedFlag = true
      this.flushLog()
      if (this.logTimer) clearInterval(this.logTimer)
      opts.onExit(code ?? -1)
    })
  }

  private handleData(data: Uint8Array) {
    // Bun may reuse the buffer after the callback returns.
    const copy = data.slice()
    this.mirror.write(copy)
    if (this.opts.logFile) this.logBuf.push(copy)
    this.opts.onData(copy)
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
      // Logging is best effort; the live stream and mirror are the source of truth.
    }
  }

  get exited() {
    return this.exitedFlag
  }

  write(data: Uint8Array | string) {
    if (!this.exitedFlag) this.proc.terminal?.write(data)
  }

  resize(cols: number, rows: number) {
    if (this.exitedFlag) return
    this.proc.terminal?.resize(cols, rows)
  }

  kill(force = false) {
    if (this.exitedFlag) return
    try {
      this.proc.kill(force ? "SIGKILL" : "SIGTERM")
    } catch {}
    if (force) this.proc.terminal?.close()
  }
}

/** The headless screen model for a session. Outlives individual processes (setup, then agent). */
export class Mirror {
  readonly term: Terminal
  private serializer = new SerializeAddon()

  constructor(cols: number, rows: number) {
    this.term = new Terminal({ cols, rows, scrollback: 2000, allowProposedApi: true })
    this.term.loadAddon(this.serializer as any)
  }

  write(data: Uint8Array | string) {
    this.term.write(data)
  }

  resize(cols: number, rows: number) {
    if (cols > 0 && rows > 0 && (cols !== this.term.cols || rows !== this.term.rows)) this.term.resize(cols, rows)
  }

  /** Wait for queued writes to be parsed, then serialize screen + recent scrollback + modes. */
  async snapshot(scrollback = 500): Promise<string> {
    await new Promise<void>((r) => this.term.write("", r))
    return this.serializer.serialize({ scrollback })
  }

  get bracketedPaste(): boolean {
    return Boolean(this.term.modes.bracketedPasteMode)
  }

  /** Plain text of the visible screen, for status heuristics and previews. */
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
