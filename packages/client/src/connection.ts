/**
 * a device's connection to one host: a pipe carrying the daemon's frames (pipe.ts: straight to the host, or through
 * its relay when the host's address can't be reached), signed in with the device's key, and the one owner of
 * retrying it. the rules:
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
import { challengeText, isPublicJwk, sign } from "@arco/core/remote/keys"
import type { Method, ParamsArg, Result } from "@arco/core/api"
import { Observable } from "./observable.ts"
import { directPipe, type Pipe, relayPipe, type Route } from "./pipe.ts"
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
  /** the way it's connecting or connected: straight to the host's address, or through its relay. */
  route: Route | null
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
  /** signing in directly, the host told something this record should keep: its identity key (new), its relay. */
  onHostChange?: (hostId: string, patch: Pick<HostRecord, "hostKey" | "relay">) => void
}

export class Connection {
  readonly state = new Observable<ConnectionState>({
    phase: "stopped",
    error: null,
    liveSince: null,
    version: null,
    route: null,
  })
  private pipe: Pipe | null = null
  /** the direct address didn't answer last time: the relay is tried, when the host has one. */
  private directFailed = false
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
        if (spec.channel === null || !this.pipe || this.phase !== "live") return
        this.pipe.send(encodeData(spec.channel, typeof data === "string" ? new TextEncoder().encode(data) : data))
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

  /** the route to try: direct, unless it just failed and the host has a relay (and the key to check it by). */
  private pickRoute(): Route {
    const relayable = Boolean(this.host.relay && this.host.hostKey)
    // paired on the relay's own page: its address is the relay's, and there's no direct way.
    const onRelay = relayable && origin(this.host.url) === origin(this.host.relay!)
    return relayable && (this.directFailed || onRelay) ? "relay" : "direct"
  }

  private open() {
    const gen = ++this.generation
    this.dropSocket("connecting")
    const route = this.pickRoute()
    this.setState({ phase: "connecting", route })
    let pipe: Pipe
    try {
      pipe =
        route === "relay"
          ? relayPipe(this.Ws, {
              relay: this.host.relay!,
              hostId: this.host.hostId,
              hostKey: this.host.hostKey!,
              deviceId: this.host.deviceId,
              key: this.key,
            })
          : directPipe(this.Ws, this.host.url)
    } catch (e) {
      this.retryLater(gen, `Couldn't connect: ${(e as Error).message}`)
      return
    }
    this.pipe = pipe
    this.decoder = new FrameDecoder()
    let challenge: ((c: { nonce: string; hostId: string }) => void) | null = null
    const challenged = new Promise<{ nonce: string; hostId: string }>((r) => (challenge = r))
    pipe.onbytes = (bytes) => {
      if (gen !== this.generation) return
      let frames: ReturnType<FrameDecoder["push"]>
      try {
        frames = this.decoder.push(bytes)
      } catch {
        pipe.close()
        this.replace("The host sent a frame that doesn't read.")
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
    pipe.onclose = (why) => {
      if (gen !== this.generation) return
      // a route that never opened: the other one is tried next, at once when there is one.
      const switched = !why.opened && this.host.relay && this.host.hostKey
      if (!why.opened && route === "direct") this.directFailed = true
      if (!why.opened && route === "relay") this.directFailed = false
      if (why.refused) {
        this.generation++
        this.dropSocket("unauthorized")
        this.setState({ phase: "unauthorized", error: why.reason })
        return
      }
      this.failPending("The connection to the host closed.")
      if (this.phase !== "unauthorized" && this.phase !== "stopped")
        this.retryLater(gen, why.reason || "The connection closed.", Boolean(switched && route === "direct"))
    }
    pipe.onopen = async () => {
      if (gen !== this.generation) return
      if (route === "direct") this.directFailed = false
      try {
        if (route === "direct") {
          const c = await Promise.race([challenged, sleep(PROBE_MS * 2).then(() => null)])
          if (gen !== this.generation) return
          if (!c) return this.replace("The host sent no challenge.")
          if (c.hostId !== this.host.hostId) {
            this.generation++
            this.dropSocket("unauthorized")
            this.setState({ phase: "unauthorized", error: "That address answers as another host than the one paired." })
            return
          }
          const signature = await sign(this.key.privateKey, challengeText(c.hostId, c.nonce, this.host.deviceId))
          const who = await this.send("auth", { deviceId: this.host.deviceId, signature }, PROBE_MS * 2, true)
          this.learn(who)
        }
        // through the relay the handshake signed this device in already.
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

  /** what the host told signing in directly: its identity key when new (never quietly swapped), its relay. */
  private learn(who: { hostKey?: unknown; relay?: unknown } | null) {
    const patch: Pick<HostRecord, "hostKey" | "relay"> = {}
    const key = who?.hostKey
    if (isPublicJwk(key) && key.x !== this.host.hostKey?.x) {
      if (!this.host.hostKey) patch.hostKey = key
      else this.opts.log?.(`${this.host.label} answered with another identity key than it paired with`)
    }
    const relay = typeof who?.relay === "string" ? who.relay : null
    if (who && relay !== (this.host.relay ?? null)) patch.relay = relay
    if (Object.keys(patch).length === 0) return
    Object.assign(this.host, patch)
    this.opts.onHostChange?.(this.host.hostId, patch)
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
    const pipe = this.pipe
    this.pipe = null
    this.sinks.clear()
    this.early.clear()
    for (const spec of this.attachments) spec.channel = null
    pipe?.close()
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
    const pipe = this.pipe
    if (!pipe?.open || (!signingIn && this.phase !== "live"))
      return Promise.reject(new RequestError("offline", "Not connected to the host."))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new RequestError("timeout", `${method} got no answer.`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      pipe.send(encodeJson({ t: "req", id, method, params }))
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

const origin = (u: string) => {
  try {
    return new URL(u).origin
  } catch {
    return u
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
