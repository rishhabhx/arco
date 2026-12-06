/**
 * A client for the Agent Client Protocol: JSON-RPC 2.0, one message per line, over an agent's
 * stdin/stdout. Requests go both ways (the agent asks for permission, files, terminals), so this is
 * a small bidirectional connection rather than a request/response helper.
 */
import { resolveArgv } from "./adapters.ts"

type Json = any

export interface AcpHandlers {
  /** Notifications from the agent (session/update). */
  notify(method: string, params: Json): void
  /** Requests from the agent; throw to answer with an error. */
  request(method: string, params: Json): Promise<Json>
}

export class AcpError extends Error {
  constructor(
    message: string,
    readonly code: number,
    readonly data?: Json,
  ) {
    super(message)
  }
}

export class AcpConnection {
  private proc: ReturnType<typeof Bun.spawn>
  private nextId = 1
  private pending = new Map<number, { resolve: (v: Json) => void; reject: (e: Error) => void }>()
  private buf = ""
  readonly exited: Promise<number>
  stderr = ""

  constructor(
    argv: string[],
    opts: { cwd: string; env?: Record<string, string> },
    private handlers: AcpHandlers,
  ) {
    this.proc = Bun.spawn(resolveArgv(argv), {
      cwd: opts.cwd,
      env: opts.env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
    })
    this.exited = this.proc.exited.then((code) => {
      for (const p of this.pending.values())
        p.reject(
          new AcpError(
            `the agent exited (${code})${this.stderr ? `: ${this.stderr.trim().split("\n").slice(-2).join(" ")}` : ""}`,
            -32000,
          ),
        )
      this.pending.clear()
      return code
    })
    void this.read()
    void this.readStderr()
  }

  private async read() {
    const dec = new TextDecoder()
    for await (const chunk of chunks(this.proc.stdout as ReadableStream<Uint8Array>)) {
      this.buf += dec.decode(chunk, { stream: true })
      let i: number
      while ((i = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, i).trim()
        this.buf = this.buf.slice(i + 1)
        if (line) this.dispatch(line)
      }
    }
  }

  private async readStderr() {
    const dec = new TextDecoder()
    for await (const chunk of chunks(this.proc.stderr as ReadableStream<Uint8Array>))
      this.stderr = (this.stderr + dec.decode(chunk)).slice(-8192)
  }

  private dispatch(line: string) {
    let msg: Json
    try {
      msg = JSON.parse(line)
    } catch {
      return // agents may log non-protocol lines; ignore them
    }
    if (msg.method && msg.id !== undefined) {
      // A request from the agent.
      this.handlers
        .request(msg.method, msg.params)
        .then((result) => this.write({ jsonrpc: "2.0", id: msg.id, result: result ?? null }))
        .catch((e: Error) =>
          this.write({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: e instanceof AcpError ? e.code : -32603, message: e.message },
          }),
        )
      return
    }
    if (msg.method) {
      this.handlers.notify(msg.method, msg.params)
      return
    }
    const p = this.pending.get(msg.id)
    if (!p) return
    this.pending.delete(msg.id)
    if (msg.error) p.reject(new AcpError(msg.error.message ?? "agent error", msg.error.code ?? -32603, msg.error.data))
    else p.resolve(msg.result)
  }

  private write(msg: Json) {
    const stdin = this.proc.stdin as import("bun").FileSink
    stdin.write(JSON.stringify(msg) + "\n")
    stdin.flush()
  }

  request(method: string, params: Json): Promise<Json> {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.write({ jsonrpc: "2.0", id, method, params })
    })
  }

  notify(method: string, params: Json) {
    this.write({ jsonrpc: "2.0", method, params })
  }

  kill() {
    try {
      this.proc.kill()
    } catch {}
  }
}

async function* chunks(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader()
  for (;;) {
    const { value, done } = await reader.read()
    if (done) return
    if (value) yield value
  }
}

export const ACP_PROTOCOL_VERSION = 1

/** Agents that speak ACP, by agent kind; overridable with [acp.commands] in config.toml. */
export const DEFAULT_ACP_COMMANDS: Record<string, string[]> = {
  opencode: ["opencode", "acp"],
  antigravity: ["agy", "acp"],
  grok: ["grok", "agent", "stdio"],
  fx: ["fx", "acp"],
  claude: ["claude-code-acp"],
  codex: ["codex-acp"],
}
