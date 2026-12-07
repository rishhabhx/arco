/**
 * Claude Code over stream-json (`claude -p --input-format stream-json --output-format stream-json --verbose`): one
 * JSON message a line each way. user messages go in; system, assistant, user (tool results), stream events and a
 * result per turn come out. control requests go both ways: arco asks (initialize, get_usage, set_model, interrupt),
 * and with `--permission-prompt-tool stdio` Claude Code asks arco whether a tool may run (can_use_tool).
 */
import { resolveArgv } from "./adapters.ts"

type Json = any

export class ClaudeStreamError extends Error {}

export class ClaudeStream {
  private proc: ReturnType<typeof Bun.spawn>
  private buf = ""
  private seq = 0
  private waiting = new Map<string, { resolve: (v: Json) => void; reject: (e: Error) => void }>()
  private listeners = new Set<(m: Json) => void>()
  /** answers Claude Code's own control requests (can_use_tool); a throw refuses. */
  onControl: ((request: Json) => Promise<Json>) | null = null
  stderr = ""
  readonly exited: Promise<number>
  readonly pid: number

  constructor(args: string[], opts: { cwd: string; env: Record<string, string> }) {
    this.proc = Bun.spawn(resolveArgv(["claude", ...args]), {
      cwd: opts.cwd,
      env: opts.env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
    })
    this.pid = this.proc.pid
    this.exited = this.proc.exited.then((code) => {
      const why = this.stderr.trim().split("\n").slice(-2).join(" ")
      for (const w of this.waiting.values())
        w.reject(new ClaudeStreamError(`Claude Code exited (${code})${why ? `: ${why}` : ""}`))
      this.waiting.clear()
      return code
    })
    void this.read()
    void this.readStderr()
  }

  private async read() {
    const reader = (this.proc.stdout as ReadableStream<Uint8Array>).getReader()
    const dec = new TextDecoder()
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      this.buf += dec.decode(value, { stream: true })
      let i: number
      while ((i = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, i).trim()
        this.buf = this.buf.slice(i + 1)
        if (line) this.dispatch(line)
      }
    }
  }

  private async readStderr() {
    const reader = (this.proc.stderr as ReadableStream<Uint8Array>).getReader()
    const dec = new TextDecoder()
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      this.stderr = (this.stderr + dec.decode(value, { stream: true })).slice(-8192)
    }
  }

  private dispatch(line: string) {
    let m: Json
    try {
      m = JSON.parse(line)
    } catch {
      return // not a protocol line
    }
    if (m?.type === "control_response") {
      const r = m.response ?? {}
      const w = this.waiting.get(String(r.request_id))
      if (!w) return
      this.waiting.delete(String(r.request_id))
      if (r.subtype === "success") w.resolve(r.response ?? null)
      else w.reject(new ClaudeStreamError(String(r.error ?? "Claude Code refused the request")))
      return
    }
    if (m?.type === "control_request") {
      const id = String(m.request_id)
      const answer = this.onControl
        ? this.onControl(m.request)
        : Promise.reject(new Error(`arco doesn't answer ${m.request?.subtype}`))
      answer.then(
        (response) =>
          this.send({ type: "control_response", response: { subtype: "success", request_id: id, response } }),
        (e: Error) =>
          this.send({ type: "control_response", response: { subtype: "error", request_id: id, error: e.message } }),
      )
      return
    }
    if (m?.type === "control_cancel_request") return
    for (const fn of this.listeners) fn(m)
  }

  /** every message Claude Code sends that isn't a control message. */
  on(fn: (m: Json) => void): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  send(m: Json) {
    try {
      const stdin = this.proc.stdin as import("bun").FileSink
      stdin.write(JSON.stringify(m) + "\n")
      stdin.flush()
    } catch {} // it has exited: exited says so
  }

  /** a control request of arco's, answered by Claude Code. */
  control(request: Record<string, unknown>, timeoutMs = 30_000): Promise<Json> {
    const id = `arco-${++this.seq}`
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id)
        reject(new ClaudeStreamError(`Claude Code didn't answer ${String(request.subtype)} in ${timeoutMs / 1000} s`))
      }, timeoutMs)
      this.waiting.set(id, {
        resolve: (v) => {
          clearTimeout(timer)
          resolve(v)
        },
        reject: (e) => {
          clearTimeout(timer)
          reject(e)
        },
      })
      this.send({ type: "control_request", request_id: id, request })
    })
  }

  /** a user message: text, as the user typed it. */
  say(text: string) {
    this.send({ type: "user", message: { role: "user", content: [{ type: "text", text }] } })
  }

  /** no more input: Claude Code finishes what it's doing and exits. */
  close() {
    try {
      ;(this.proc.stdin as import("bun").FileSink).end()
    } catch {}
  }

  kill() {
    try {
      this.proc.kill()
    } catch {}
  }
}

/** flags that keep a Claude Code run arco makes for itself quiet: no settings (so no hooks), no MCP servers. */
export const QUIET_CLAUDE = ["--setting-sources", "", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}']

/** the stream-json flags every structured Claude Code run takes. */
export const STREAM_JSON = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"]
