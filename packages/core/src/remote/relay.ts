/**
 * the host's side of a relay (relay-wire.ts): a control connection kept open to the relay, in the room named by
 * this host's identity key, and a connection of its own for each device that comes through it. each device's
 * stream is end to end (e2e.ts): the device signs in by the handshake, so its connection starts signed in, and the
 * relay forwards bytes it can't read.
 *
 * the control connection comes back by itself when it drops, waiting longer each time (up to a minute).
 */
import type { Conn, ConnSocket } from "../daemon/shared.ts"
import { type E2eChannel, type E2eHello, hostHandshake } from "./e2e.ts"
import { type PublicJwk, sign, thumbprint } from "./keys.ts"
import { CLOSE, PING, PING_MS, PONG, registerText, relayBase } from "./relay-wire.ts"

export interface RelayHost {
  hostId(): string
  identity(): Promise<{ privateKey: CryptoKey; publicJwk: PublicJwk }>
  /** a paired device's key, null when it isn't paired or was revoked. */
  deviceKey(deviceId: string): PublicJwk | null
  /**
   * a device pairing through the relay, its secret sent sealed: what /pair answers ({ok:true, hostId, deviceId,
   * …} or {ok:false, reason, message}).
   */
  pair(
    secret: unknown,
    publicKey: PublicJwk,
    o: { label?: unknown; platform?: unknown },
  ): Promise<Record<string, unknown>>
  /** a device signed in through the relay: its connection. */
  connect(socket: ConnSocket, deviceId: string): Conn
  onBytes(conn: Conn, bytes: Uint8Array): void
  onClose(conn: Conn): void
  log(...msg: unknown[]): void
}

export interface RelayState {
  url: string
  /** the room is this host's: devices can come through. */
  connected: boolean
  error: string | null
  streams: number
  /** the relay serves the web app: pairing links can open on it. */
  web: boolean
}

/** a message on the relay stays under its limit (1 MiB); frames are a stream, so a write can go in pieces. */
const CHUNK = 256 * 1024
const BACKOFF_MS = [1000, 2000, 5000, 10_000, 30_000, 60_000]
/** how long a device has to finish the handshake. */
const HANDSHAKE_MS = 15_000
const PAIR_FAILURES_PER_MINUTE = 20

export class RelayLink {
  private control: WebSocket | null = null
  private stopped = false
  private attempt = 0
  private timer: ReturnType<typeof setTimeout> | null = null
  private pinger: ReturnType<typeof setInterval> | null = null
  private streams = new Set<WebSocket>()
  private connected = false
  private error: string | null = null
  private web = false
  private pairFailures: number[] = []

  constructor(
    readonly url: string,
    private host: RelayHost,
    private WS: typeof WebSocket = WebSocket,
    private pingMs = PING_MS,
  ) {}

  state(): RelayState {
    return { url: this.url, connected: this.connected, error: this.error, streams: this.streams.size, web: this.web }
  }

  start() {
    this.stopped = false
    void this.open()
  }

  stop() {
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.stopPinging()
    this.connected = false
    try {
      this.control?.close()
    } catch {}
    this.control = null
    for (const s of [...this.streams]) s.close()
    this.streams.clear()
  }

  private async open() {
    if (this.stopped) return
    let base: string
    let key: Awaited<ReturnType<RelayHost["identity"]>>
    let room: string
    try {
      base = relayBase(this.url)
      key = await this.host.identity()
      room = await thumbprint(key.publicJwk)
    } catch (e) {
      this.error = (e as Error).message
      return
    }
    if (this.stopped) return
    const ws = new this.WS(`${base}/host?room=${room}`)
    this.control = ws
    ws.onmessage = async (e) => {
      if (typeof e.data !== "string") return
      if (e.data === PONG) return void (this.unanswered = 0)
      let m: any
      try {
        m = JSON.parse(e.data)
      } catch {
        return
      }
      if (m.t === "challenge" && typeof m.nonce === "string") {
        const sig = await sign(key.privateKey, registerText(room, m.nonce))
        ws.send(JSON.stringify({ t: "register", hostKey: key.publicJwk, sig }))
      } else if (m.t === "registered") {
        this.connected = true
        this.error = null
        this.attempt = 0
        this.host.log("relay", `connected to ${this.url}`)
        this.startPinging(ws)
        void fetch(`${this.url}/health`, { signal: AbortSignal.timeout(10_000) })
          .then((r) => r.json())
          .then((h: { web?: unknown }) => (this.web = h?.web === true))
          .catch(() => {})
      } else if (m.t === "open" && typeof m.stream === "string") this.stream(base, room, m.stream)
    }
    ws.onerror = () => {}
    ws.onclose = (e) => this.dropped(ws, e.code, e.reason)
  }

  /** the control connection is gone (or given up on): connect again, waiting longer each time. */
  private dropped(ws: WebSocket, code: number, reason: string) {
    if (this.control !== ws) return
    this.stopPinging()
    this.control = null
    this.connected = false
    if (this.stopped) return
    this.error =
      code === CLOSE.refused
        ? "the relay refused this host's key"
        : code === CLOSE.replaced
          ? "another connection of this host took its place on the relay"
          : `not connected to the relay${reason ? `: ${reason}` : ""}`
    const wait = BACKOFF_MS[Math.min(this.attempt++, BACKOFF_MS.length - 1)]!
    this.timer = setTimeout(() => void this.open(), wait)
    this.timer.unref?.()
  }

  private unanswered = 0

  /**
   * a connection can go without either side hearing (a router forgets it, the machine slept): pinged, and two pings
   * unanswered, it's closed and made again. the relay answers without waking (Cloudflare's rooms sleep).
   */
  private startPinging(ws: WebSocket) {
    this.stopPinging()
    this.unanswered = 0
    this.pinger = setInterval(() => {
      if (this.unanswered >= 2) {
        this.host.log("relay", "no answer from the relay; connecting again")
        // a dead connection may never say it closed: given up on here.
        try {
          ws.close(4000, "no answer")
        } catch {}
        return this.dropped(ws, 4000, "no answer")
      }
      this.unanswered++
      try {
        ws.send(PING)
      } catch {}
    }, this.pingMs)
    this.pinger.unref?.()
  }

  private stopPinging() {
    if (this.pinger) clearInterval(this.pinger)
    this.pinger = null
  }

  /** a device came for this host: join its stream, check who it is, then it's a connection like any other. */
  private stream(base: string, room: string, id: string) {
    const ws = new this.WS(`${base}/stream?room=${room}&stream=${encodeURIComponent(id)}`)
    ws.binaryType = "arraybuffer"
    this.streams.add(ws)
    let conn: Conn | null = null
    let channel: E2eChannel | null = null
    let handshake: Awaited<ReturnType<typeof hostHandshake>> | null = null
    let closed = false
    let answered = false
    // messages are handled one at a time, in order: opening is async and the counters must match.
    let inbound = Promise.resolve()
    let outbound = Promise.resolve()
    let queued = 0
    const end = (code = 1000, reason = "") => {
      if (closed) return
      closed = true
      clearTimeout(deadline)
      this.streams.delete(ws)
      try {
        ws.close(code, reason)
      } catch {}
      if (conn) this.host.onClose(conn)
    }
    const deadline = setTimeout(() => !channel && end(CLOSE.timeout, "the handshake took too long"), HANDSHAKE_MS)
    deadline.unref?.()

    const socket: ConnSocket = {
      write: (data) => {
        if (closed || !channel) return
        const ch = channel
        for (let at = 0; at < data.byteLength; at += CHUNK) {
          const piece = data.slice(at, at + CHUNK)
          queued += piece.byteLength
          outbound = outbound.then(async () => {
            const sealed = await ch.seal(piece)
            queued -= piece.byteLength
            if (!closed) ws.send(sealed)
          })
        }
        outbound = outbound.catch(() => end(1011, "couldn't seal"))
      },
      get destroyed() {
        return closed
      },
      destroy: () => end(),
      buffered: () => queued + ws.bufferedAmount,
    }

    const handle = async (data: string | ArrayBuffer) => {
      if (closed) return
      if (channel) {
        if (typeof data === "string") return end(1003, "sealed frames only")
        let plain: Uint8Array
        try {
          plain = await channel.open(new Uint8Array(data))
        } catch {
          return end(CLOSE.refused, "a message didn't open")
        }
        if (conn) return this.host.onBytes(conn, plain)
        // a device pairing: one message, its secret; the answer goes out, then the stream ends.
        if (handshake?.pairKey && !answered) {
          answered = true
          socket.write(await this.pairAnswer(plain, handshake.pairKey))
          outbound = outbound.then(() => end(1000, "paired"))
        }
        return
      }
      if (typeof data !== "string") return end(CLOSE.refused, "the handshake comes first")
      let m: any
      try {
        m = JSON.parse(data)
      } catch {
        return end(CLOSE.refused, "not a handshake")
      }
      if (!handshake) {
        try {
          const key = await this.host.identity()
          handshake = await hostHandshake(m as E2eHello, {
            hostId: this.host.hostId(),
            hostKey: key.privateKey,
            hostPublic: key.publicJwk,
          })
        } catch (e) {
          return end(CLOSE.refused, (e as Error).message)
        }
        ws.send(JSON.stringify(handshake.reply))
        return
      }
      const deviceKey = handshake.pairKey ?? this.host.deviceKey(handshake.deviceId)
      const ch = deviceKey ? await handshake.finish(m, deviceKey) : null
      if (!ch) {
        this.host.log("relay", `refused ${handshake.deviceId}: not a paired device, or its key didn't sign`)
        return end(CLOSE.refused, "this device isn't paired with this host, or was revoked")
      }
      channel = ch
      clearTimeout(deadline)
      // a device pairing has no connection yet: its next message is the secret.
      if (!handshake.pairKey) conn = this.host.connect(socket, handshake.deviceId)
    }
    ws.onmessage = (e) => {
      inbound = inbound.then(() => handle(e.data as string | ArrayBuffer)).catch(() => end(1011))
    }
    ws.onerror = () => {}
    ws.onclose = () => end()
  }

  /** a pairing device's sealed secret, redeemed as /pair would: the answer, to seal back. */
  private async pairAnswer(plain: Uint8Array, pairKey: PublicJwk): Promise<Uint8Array> {
    const now = Date.now()
    this.pairFailures = this.pairFailures.filter((t) => now - t < 60_000)
    let answer: Record<string, unknown>
    if (this.pairFailures.length >= PAIR_FAILURES_PER_MINUTE)
      answer = { ok: false, reason: "too_many_attempts", message: "Too many pairing attempts. Wait a minute." }
    else {
      let m: any = null
      try {
        m = JSON.parse(new TextDecoder().decode(plain))
      } catch {}
      answer = await this.host.pair(m?.secret, pairKey, { label: m?.label, platform: m?.platform })
      if (!answer.ok) this.pairFailures.push(now)
    }
    return new TextEncoder().encode(JSON.stringify(answer))
  }
}
