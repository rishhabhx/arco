/**
 * the relay on Cloudflare: a Worker in front, a Durable Object per room (one per host, named by its key's
 * thumbprint), so a host and the devices that come for it always meet in the same place. each object runs the
 * same room and endpoint code as the Bun relay; nothing is stored, and a room that empties is let go.
 *
 * deploy (on your own Cloudflare account): `bunx wrangler deploy` in services/relay. local: `bunx wrangler dev`.
 */
import { closed, health, opened, received, type Side, sideOf } from "./endpoint.ts"
import { CLOSE, PING, PONG, type RelaySocket, Room } from "./room.ts"
import { WEB_HEADERS } from "@arco/core/remote/web-headers"

// the few Workers types this needs, so the workspace doesn't carry Cloudflare's.
interface CfSocket {
  send(data: string | ArrayBuffer): void
  close(code?: number, reason?: string): void
  serializeAttachment(v: unknown): void
  deserializeAttachment(): unknown
}
declare const WebSocketPair: { new (): { 0: CfSocket; 1: CfSocket } }
declare const WebSocketRequestResponsePair: { new (request: string, response: string): unknown }
interface DurableObjectState {
  acceptWebSocket(ws: CfSocket, tags?: string[]): void
  getWebSockets(tag?: string): CfSocket[]
  setWebSocketAutoResponse(pair: unknown): void
}
interface DurableObjectId {}
interface DurableObjectNamespace {
  idFromName(name: string): DurableObjectId
  get(id: DurableObjectId): { fetch(req: Request): Promise<Response> }
}
interface Env {
  ROOMS: DurableObjectNamespace
  /** the web app's build (wrangler.toml [assets]), when this relay serves it. */
  ASSETS?: { fetch(req: Request): Promise<Response> }
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url)
    if (url.pathname === "/health") return Response.json(health(Boolean(env.ASSETS)))
    const at = sideOf(url)
    if (!at) {
      if (!env.ASSETS || req.method !== "GET") return new Response("not found\n", { status: 404 })
      // the web app, with the headers it's always served with.
      const page = await env.ASSETS.fetch(req)
      const res = new Response(page.body, page)
      for (const [k, v] of Object.entries(WEB_HEADERS)) res.headers.set(k, v)
      return res
    }
    if (req.headers.get("upgrade")?.toLowerCase() !== "websocket")
      return new Response("a WebSocket is expected here\n", { status: 426 })
    return env.ROOMS.get(env.ROOMS.idFromName(at.room)).fetch(req)
  },
}

/** what each socket of a room carries through the room's sleep: which room, and which side it is. */
interface Attachment {
  room: string
  side: Side
}

/**
 * one host's room. its sockets are accepted through the hibernation API: a room with only its host connected, and
 * nothing said, sleeps and costs nothing, its sockets kept open. the host's ping is answered without waking it. woken,
 * the room is put back together from what each socket carries.
 */
export class RoomObject {
  private room: Room | null = null
  private socks = new WeakMap<CfSocket, RelaySocket>()

  constructor(private state: DurableObjectState) {
    state.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG))
  }

  /** what the room sends goes as an ArrayBuffer of exactly its bytes: workerd sends a view's buffer, not the view. */
  private sock(ws: CfSocket): RelaySocket {
    let s = this.socks.get(ws)
    if (!s) {
      s = {
        send: (d) =>
          ws.send(typeof d === "string" ? d : (d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength) as ArrayBuffer)),
        close: (code, reason) => ws.close(code, reason),
      }
      this.socks.set(ws, s)
    }
    return s
  }

  private roomFor(name: string): Room {
    if (this.room) return this.room
    const room = new Room(name)
    this.room = room
    // woken from sleep: the host's connection and the streams as they were.
    const sides = this.state.getWebSockets().map((ws) => ({ ws, a: ws.deserializeAttachment() as Attachment | null }))
    for (const { ws, a } of sides) if (a?.side.kind === "host" && a.side.registered) room.adoptControl(this.sock(ws))
    for (const { ws, a } of sides) {
      if (a?.side.kind !== "device" || !a.side.stream) continue
      const id = a.side.stream
      const host = sides.find((x) => x.a?.side.kind === "stream" && x.a.side.joined && x.a.side.stream === id)
      if (host) room.adoptStream(id, this.sock(ws), this.sock(host.ws))
      else ws.close(CLOSE.peerGone, "the stream was lost")
    }
    return room
  }

  private attachment(ws: CfSocket): Attachment | null {
    return ws.deserializeAttachment() as Attachment | null
  }

  async fetch(req: Request): Promise<Response> {
    const at = sideOf(new URL(req.url))
    if (!at) return new Response("not found\n", { status: 404 })
    const room = this.roomFor(at.room)
    const pair = new WebSocketPair()
    const ws = pair[1]
    this.state.acceptWebSocket(ws)
    opened(room, at.side, this.sock(ws))
    ws.serializeAttachment({ room: at.room, side: at.side } satisfies Attachment)
    return new Response(null, { status: 101, webSocket: pair[0] } as ResponseInit)
  }

  async webSocketMessage(ws: CfSocket, msg: string | ArrayBuffer) {
    const a = this.attachment(ws)
    if (!a) return ws.close(1011, "relay error")
    const room = this.roomFor(a.room)
    const data = typeof msg === "string" ? msg : new Uint8Array(msg)
    const before = JSON.stringify(a.side)
    await received(room, a.side, this.sock(ws), data)
    // a host that signed in is kept as signed in, for when the room wakes.
    if (JSON.stringify(a.side) !== before) ws.serializeAttachment(a)
  }

  async webSocketClose(ws: CfSocket, code: number, reason: string) {
    const a = this.attachment(ws)
    if (a) closed(this.roomFor(a.room), a.side, this.sock(ws), code, reason)
  }

  async webSocketError(ws: CfSocket) {
    await this.webSocketClose(ws, 1006, "")
  }
}
