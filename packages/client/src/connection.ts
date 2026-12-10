/**
 * a device's connection to one host: a WebSocket carrying the daemon's frames, signed in with the device's key, and
 * the one owner of retrying it. the rules:
 *
 * - one retry loop: jittered, capped backoff, reset once a connection has stayed up; an unauthorized device waits
 *   for an explicit wake (pairing again) instead of retrying.
 * - wake() (the app came back to the foreground, the network changed) probes a live connection rather than
 *   replacing it; only a failed probe replaces it. when the device was suspended a socket can die without a close
 *   event, so a probe that gets no answer counts as failed.
 * - requests are never replayed: one made while not live fails at once, and one in flight when the socket goes
 *   fails too. retrying is the caller's choice.
 * - what follows a connection (the sessions' subscription, attached terminals) follows its replacement: onLive
 *   hooks run on every new connection, and attachments are attached again (their screen comes again).
 */
import { encodeData, encodeJson, FRAME_DATA, FrameDecoder, type EventMsg, type Response } from "@arco/core/protocol"
import { challengeText, isPublicJwk, type PublicJwk, sign } from "@arco/core/remote/keys"
import type { Method, ParamsArg, Result } from "@arco/core/api"
import { Observable } from "./observable.ts"
import type { DeviceKey, HostRecord } from "./storage.ts"

export type Phase = "connecting" | "live" | "offline" | "unauthorized" | "stopped"

export interface ConnectionState {
  phase: Phase
  /** why it isn't live, in a sentence. */
  error: string | null
  /** when it last became live. */
  liveSince: number | null
  /** the host's arco version, once signed in. */
  version: string | null
}

export class RequestError extends Error {
  constructor(
    readonly reason: string,
    message: string,
    readonly next?: string,
  ) {
    super(message)
  }
}

export interface Attachment {
  write(data: Uint8Array | string): void
  resize(cols: number, rows: number): void
  detach(): void
}

interface AttachSpec {
  sessionId: string
  cols: number
  rows: number
  interactive: boolean
  onData: (d: Uint8Array) => void
  channel: number | null
}

const BACKOFF_MIN = 500
const BACKOFF_MAX = 30_000
/** a connection up this long resets the backoff. */
const STABLE_MS = 10_000
const PROBE_MS = 4_000
const REQUEST_MS = 60_000

export interface ConnectionOptions {
  /** what `hello` says this client is. */
  client?: string
  /** a WebSocket constructor (React Native's, a test's). */
  WebSocket?: typeof WebSocket
  /** called with what went wrong signing in, for logs. */
  log?: (msg: string) => void
  /** the host told its identity key, signed in over a direct route, and this record didn't have it yet. */
  onHostKey?: (hostId: string, key: PublicJwk) => void
}

export class Connection {
  readonly state = new Observable<ConnectionState>({ phase: "stopped", error: null, liveSince: null, version: null })
  private ws: WebSocket | null = null
  private decoder = new FrameDecoder()
  private nextId = 1
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: any) => void; timer: any }>()
  private listeners = new Map<string, Set<(data: any) => void>>()
  private liveHooks = new Set<() => void>()
  private attachments = new Set<AttachSpec>()
  private sinks = new Map<number, AttachSpec>()
  /** output for a channel whose attach answer is still on its way (the screen follows the answer at once). */
  private early = new Map<number, Uint8Array[]>()
  private attempt = 0
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private stableTimer: ReturnType<typeof setTimeout> | null = null
  private generation = 0
  private Ws: typeof WebSocket

  constructor(
    readonly host: HostRecord,
    private key: DeviceKey,
    private opts: ConnectionOptions = {},
  ) {
    this.Ws = opts.WebSocket ?? WebSocket
  }

  get phase(): Phase {
    return this.state.get().phase
  }

  start() {
    if (this.phase !== "stopped" && this.phase !== "unauthorized") return
    this.attempt = 0
    this.open()
  }

  stop() {
    this.generation++
    this.clearTimers()
    this.dropSocket("stopped")
    this.setState({ phase: "stopped", error: null })
  }

  /** the app came back, or the network changed: check a live connection, retry a waiting one now. */
  async wake() {
    const phase = this.phase
    if (phase === "live") {
      const ok = await this.probe()
      if (!ok && this.phase === "live") this.replace("No answer from the host.")
      return
    }
    if (phase === "offline" || phase === "unauthorized") {
      this.clearTimers()
      this.attempt = 0
      this.open()
    }
  }

  /** a request to the host's daemon, typed by its handler (api.ts). fails at once when not live. */
  request<M extends Method>(method: M, ...[params]: ParamsArg<M>): Promise<Result<M>> {
    return this.send(method, params ?? {}, REQUEST_MS)
  }

  on(event: string, fn: (data: any) => void): () => void {
    const set = this.listeners.get(event) ?? new Set()
    set.add(fn)
    this.listeners.set(event, set)
    return () => set.delete(fn)
  }

  /** run on every new live connection (and now, if live): what must be asked again after a reconnect. */
  onLive(fn: () => void): () => void {
    this.liveHooks.add(fn)
    if (this.phase === "live") fn()
    return () => this.liveHooks.delete(fn)
  }

  /**
   * a session's terminal: its screen, then live output, to onData; attached again after a reconnect (the screen
   * comes again). interactive needs the terminal scope.
   */
  attach(
    sessionId: string,
    opts: { cols: number; rows: number; interactive?: boolean; onData: (d: Uint8Array) => void },
  ): Attachment {
    const spec: AttachSpec = {
      sessionId,
      cols: opts.cols,
      rows: opts.rows,
      interactive: Boolean(opts.interactive),
      onData: opts.onData,
      channel: null,
    }
    this.attachments.add(spec)
    if (this.phase === "live") void this.attachNow(spec)
    return {
      write: (data) => {
        if (spec.channel === null || !this.ws || this.phase !== "live") return
        this.ws.send(encodeData(spec.channel, typeof data === "string" ? new TextEncoder().encode(data) : data))
      },
      resize: (cols, rows) => {
        spec.cols = cols
        spec.rows = rows
        if (spec.channel !== null && this.phase === "live")
          void this.request("session.resize", { channel: spec.channel, cols, rows }).catch(() => {})
      },
      detach: () => {
        this.attachments.delete(spec)
        if (spec.channel !== null) {
          this.sinks.delete(spec.channel)
          if (this.phase === "live") void this.request("session.detach", { channel: spec.channel }).catch(() => {})
        }
        spec.channel = null
      },
    }
  }

  // ---------------------------------------------------------------- internals

  private setState(p: Partial<ConnectionState>) {
    this.state.set({ ...this.state.get(), ...p })
  }

  private clearTimers() {
    if (this.retryTimer) clearTimeout(this.retryTimer)
    if (this.stableTimer) clearTimeout(this.stableTimer)
    this.retryTimer = this.stableTimer = null
  }

  private open() {
    const gen = ++this.generation
    this.dropSocket("connecting")
    this.setState({ phase: "connecting" })
    const url = `${this.host.url.replace(/^http/, "ws")}/ws`
    let ws: WebSocket
    try {
      ws = new this.Ws(url)
    } catch (e) {
      this.retryLater(gen, `Couldn't connect: ${(e as Error).message}`)
      return
    }
    ws.binaryType = "arraybuffer"
    this.ws = ws
    this.decoder = new FrameDecoder()
    let challenge: ((c: { nonce: string; hostId: string }) => void) | null = null
    const challenged = new Promise<{ nonce: string; hostId: string }>((r) => (challenge = r))
    ws.onmessage = (e) => {
      if (gen !== this.generation || !(e.data instanceof ArrayBuffer)) return
      let frames: ReturnType<FrameDecoder["push"]>
      try {
        frames = this.decoder.push(new Uint8Array(e.data))
      } catch {
        ws.close()
        return
      }
      for (const f of frames) {
        if (f.type === FRAME_DATA) {
          const sink = this.sinks.get(f.channel)
          if (sink) sink.onData(f.data)
          else {
            const held = this.early.get(f.channel) ?? []
            if (held.length < 256) held.push(f.data)
            this.early.set(f.channel, held)
          }
        } else if (f.msg.t === "res") this.onResponse(f.msg)
        else if (f.msg.t === "evt") {
          if (f.msg.event === "auth.challenge") challenge?.(f.msg.data as { nonce: string; hostId: string })
          else this.onEvent(f.msg)
        }
      }
    }
    ws.onclose = () => {
      if (gen !== this.generation) return
      this.failPending("The connection to the host closed.")
      if (this.phase !== "unauthorized" && this.phase !== "stopped") this.retryLater(gen, "The connection closed.")
    }
    ws.onerror = () => {}
    ws.onopen = async () => {
      if (gen !== this.generation) return
      const c = await Promise.race([challenged, sleep(PROBE_MS * 2).then(() => null)])
      if (gen !== this.generation) return
      if (!c) return this.replace("The host sent no challenge.")
      if (c.hostId !== this.host.hostId) {
        this.generation++
        this.dropSocket("unauthorized")
        this.setState({ phase: "unauthorized", error: "That address answers as another host than the one paired." })
        return
      }
      try {
        const signature = await sign(this.key.privateKey, challengeText(c.hostId, c.nonce, this.host.deviceId))
        const who = await this.send("auth", { deviceId: this.host.deviceId, signature }, PROBE_MS * 2, true)
        if (isPublicJwk(who?.hostKey) && who.hostKey.x !== this.host.hostKey?.x) {
          // a key that changed isn't taken quietly: only one learned for the first time is.
          if (!this.host.hostKey) {
            this.host.hostKey = who.hostKey
            this.opts.onHostKey?.(this.host.hostId, who.hostKey)
          } else this.opts.log?.(`${this.host.label} answered with another identity key than it paired with`)
        }
        const hello = await this.send("hello", { client: this.opts.client ?? "web", pid: 0 }, PROBE_MS * 2, true)
        if (gen !== this.generation) return
        this.setState({ phase: "live", error: null, liveSince: Date.now(), version: hello?.version ?? null })
        this.stableTimer = setTimeout(() => (this.attempt = 0), STABLE_MS)
        for (const spec of this.attachments) void this.attachNow(spec)
        for (const fn of [...this.liveHooks]) fn()
      } catch (e) {
        if (gen !== this.generation) return
        if (e instanceof RequestError && e.reason === "unauthorized") {
          this.opts.log?.(e.message)
          this.generation++
          this.dropSocket("unauthorized")
          this.setState({ phase: "unauthorized", error: e.message })
        } else this.replace((e as Error).message)
      }
    }
  }

  private async attachNow(spec: AttachSpec) {
    try {
      const res = await this.send(
        "session.attach",
        { id: spec.sessionId, cols: spec.cols, rows: spec.rows, interactive: spec.interactive, claim: false },
        REQUEST_MS,
      )
      if (!this.attachments.has(spec)) {
        void this.request("session.detach", { channel: res.channel }).catch(() => {})
        return
      }
      spec.channel = res.channel
      this.sinks.set(res.channel, spec)
      for (const d of this.early.get(res.channel) ?? []) spec.onData(d)
      this.early.delete(res.channel)
    } catch (e) {
      this.opts.log?.(`attach ${spec.sessionId}: ${(e as Error).message}`)
    }
  }

  /** a request that answers within PROBE_MS: whether the connection still works. */
  private async probe(): Promise<boolean> {
    try {
      await this.send("daemon.info", {}, PROBE_MS)
      return true
    } catch {
      return false
    }
  }

  private replace(why: string) {
    const gen = ++this.generation
    this.failPending(why)
    this.dropSocket("offline")
    this.retryLater(gen, why, true)
  }

  private retryLater(gen: number, why: string, now = false) {
    if (gen !== this.generation && !now) return
    this.clearTimers()
    this.dropSocket("offline")
    this.setState({ phase: "offline", error: why })
    const base = Math.min(BACKOFF_MAX, BACKOFF_MIN * 2 ** this.attempt++)
    const delay = now && this.attempt <= 1 ? 0 : base / 2 + Math.random() * (base / 2)
    const at = this.generation
    this.retryTimer = setTimeout(() => {
      if (at === this.generation && this.phase === "offline") this.open()
    }, delay)
  }

  private dropSocket(_why: string) {
    const ws = this.ws
    this.ws = null
    this.sinks.clear()
    this.early.clear()
    for (const spec of this.attachments) spec.channel = null
    if (ws) {
      ws.onmessage = ws.onclose = ws.onopen = ws.onerror = null
      try {
        ws.close()
      } catch {}
    }
    this.failPending("The connection to the host closed.")
  }

  private failPending(why: string) {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer)
      p.reject(new RequestError("offline", why))
    }
    this.pending.clear()
  }

  private send(method: string, params: unknown, timeoutMs: number, signingIn = false): Promise<any> {
    const ws = this.ws
    if (ws?.readyState !== 1 || (!signingIn && this.phase !== "live"))
      return Promise.reject(new RequestError("offline", "Not connected to the host."))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new RequestError("timeout", `${method} got no answer.`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      ws.send(encodeJson({ t: "req", id, method, params }))
    })
  }

  private onResponse(msg: Response) {
    const p = this.pending.get(msg.id)
    if (!p) return
    this.pending.delete(msg.id)
    clearTimeout(p.timer)
    if (msg.ok) p.resolve(msg.result)
    else p.reject(new RequestError(msg.error.reason, msg.error.message, msg.error.next))
  }

  private onEvent(msg: EventMsg) {
    for (const fn of this.listeners.get(msg.event) ?? []) fn(msg.data)
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
