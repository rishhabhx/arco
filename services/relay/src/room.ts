/**
 * one host's room on the relay. the host keeps a control connection open; each device that comes for it gets a
 * stream, which the host joins with a connection of its own; the room forwards each side's messages to the other
 * as they are. what they carry is encrypted end to end (core/src/remote/e2e.ts): the room can't read it, only count
 * it.
 *
 *  - a room is named by the thumbprint of the host's identity key, and the host proves it holds that key to take
 *    the room, so no one else can answer for it.
 *  - a stream the host doesn't join soon is closed; what a device sent meanwhile waits, up to a limit.
 *  - nothing is kept: a relay that restarts only makes hosts and devices connect again.
 *
 * the room knows sockets only by what it needs of them, so the same code runs on Bun and in a Durable Object.
 */
import { type PublicJwk, thumbprint, verify } from "@arco/core/remote/keys"
import { CLOSE, registerText } from "@arco/core/remote/relay-wire"

export { CLOSE, PING, PONG, RELAY_VERSION, registerText } from "@arco/core/remote/relay-wire"

export interface RelaySocket {
  send(data: string | Uint8Array): void
  close(code?: number, reason?: string): void
}

export const LIMITS = {
  /** streams one host has open at once. */
  streams: 64,
  /** bytes a device may send before its host joins the stream. */
  pending: 256 * 1024,
  /** how long the host has to join a stream. */
  joinMs: 10_000,
  /** the largest message forwarded. */
  message: 1024 * 1024,
}


interface Stream {
  device: RelaySocket
  host: RelaySocket | null
  pending: (string | Uint8Array)[]
  pendingBytes: number
  /** the host has this long to join; null once it has (or for a stream put back after the room slept). */
  timer: ReturnType<typeof setTimeout> | null
}

const size = (d: string | Uint8Array) => (typeof d === "string" ? d.length * 2 : d.byteLength)
const token = () => {
  const b = crypto.getRandomValues(new Uint8Array(18))
  return btoa(String.fromCharCode(...b)).replaceAll("+", "-").replaceAll("/", "_")
}

export class Room {
  private control: RelaySocket | null = null
  private streams = new Map<string, Stream>()
  /** bytes forwarded each way, for limits and the operator's counts. */
  readonly counted = { up: 0, down: 0 }

  constructor(readonly name: string) {}

  get online() {
    return this.control !== null
  }

  /** a host signing in to its room: true when it holds the key the room is named for. */
  async register(socket: RelaySocket, nonce: string, msg: { hostKey?: unknown; sig?: unknown }): Promise<boolean> {
    const key = msg.hostKey as PublicJwk
    if (!key || typeof msg.sig !== "string") return false
    if ((await thumbprint(key).catch(() => "")) !== this.name) return false
    if (!(await verify(key, registerText(this.name, nonce), msg.sig))) return false
    // the newest connection of the host wins: the old one is likely dead without knowing it.
    // the new one is the room's before the old one closes: a close can be handled at once, and must find it replaced.
    const old = this.control
    this.control = socket
    if (old && old !== socket) old.close(CLOSE.replaced, "the host connected again")
    socket.send(JSON.stringify({ t: "registered", room: this.name }))
    return true
  }

  /**
   * a room put back together after it slept (a Durable Object that hibernated): its host's connection, signed in
   * before, and its streams as they were. a stream still waiting for its host isn't kept: its device tries again.
   */
  adoptControl(socket: RelaySocket) {
    this.control = socket
  }

  adoptStream(id: string, device: RelaySocket, host: RelaySocket) {
    this.streams.set(id, { device, host, pending: [], pendingBytes: 0, timer: null })
  }

    controlClosed(socket: RelaySocket) {
    if (this.control !== socket) return
    this.control = null
    for (const id of [...this.streams.keys()]) this.end(id, CLOSE.hostOffline, "the host went away")
  }

  /** a device comes for the host: a stream id, or null (the room closed the device with the reason). */
  openStream(device: RelaySocket): string | null {
    if (!this.control) {
      device.close(CLOSE.hostOffline, "the host isn't connected to the relay")
      return null
    }
    if (this.streams.size >= LIMITS.streams) {
      device.close(CLOSE.tooMany, "the host has too many connections through the relay")
      return null
    }
    const id = token()
    const timer = setTimeout(() => this.end(id, CLOSE.timeout, "the host didn't answer"), LIMITS.joinMs)
    this.streams.set(id, { device, host: null, pending: [], pendingBytes: 0, timer })
    this.control.send(JSON.stringify({ t: "open", stream: id }))
    return id
  }

  /** the host joins a stream it was told of; false if there's no such stream (or it's taken). */
  joinStream(id: string, host: RelaySocket): boolean {
    const s = this.streams.get(id)
    if (!s || s.host) return false
    if (s.timer) clearTimeout(s.timer)
    s.host = host
    for (const m of s.pending) host.send(m)
    s.pending = []
    s.pendingBytes = 0
    return true
  }

  fromDevice(id: string, data: string | Uint8Array) {
    const s = this.streams.get(id)
    if (!s) return
    if (size(data) > LIMITS.message) return this.end(id, CLOSE.tooBig, "message too large")
    this.counted.up += size(data)
    if (s.host) return s.host.send(data)
    s.pendingBytes += size(data)
    if (s.pendingBytes > LIMITS.pending) return this.end(id, CLOSE.tooBig, "too much sent before the host answered")
    s.pending.push(data)
  }

  fromHost(id: string, data: string | Uint8Array) {
    const s = this.streams.get(id)
    if (!s) return
    if (size(data) > LIMITS.message) return this.end(id, CLOSE.tooBig, "message too large")
    this.counted.down += size(data)
    s.device.send(data)
  }

  /** either side of a stream closed: the other side is closed too. */
  end(id: string, code: number = CLOSE.peerGone, reason = "the other side closed") {
    const s = this.streams.get(id)
    if (!s) return
    this.streams.delete(id)
    if (s.timer) clearTimeout(s.timer)
    try {
      s.device.close(code, reason)
    } catch {}
    try {
      s.host?.close(code, reason)
    } catch {}
  }

  get streamCount() {
    return this.streams.size
  }
}
