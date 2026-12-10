/**
 * the relay on Cloudflare: a Worker in front, a Durable Object per room (one per host, named by its key's
 * thumbprint), so a host and the devices that come for it always meet in the same place. each object runs the
 * same room and endpoint code as the Bun relay; nothing is stored, and a room that empties is let go.
 *
 * deploy (on your own Cloudflare account): `bunx wrangler deploy` in services/relay. local: `bunx wrangler dev`.
 */
import { closed, health, opened, received, type Side, sideOf } from "./endpoint.ts"
import { type RelaySocket, Room } from "./room.ts"
import { WEB_HEADERS } from "@arco/core/remote/web-headers"

// the few Workers types this needs, so the workspace doesn't carry Cloudflare's.
interface CfSocket {
  binaryType?: string
  accept(): void
  send(data: string | ArrayBuffer | Uint8Array): void
  close(code?: number, reason?: string): void
  addEventListener(type: "message", fn: (e: { data: string | ArrayBuffer | Blob }) => void): void
  addEventListener(type: "close", fn: (e: { code: number; reason: string }) => void): void
  addEventListener(type: "error", fn: () => void): void
}
declare const WebSocketPair: { new (): { 0: CfSocket; 1: CfSocket } }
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

/** one host's room. its sockets are accepted here (not hibernated: a room holds its streams in memory). */
export class RoomObject {
  private room: Room | null = null

  async fetch(req: Request): Promise<Response> {
    const at = sideOf(new URL(req.url))
    if (!at) return new Response("not found\n", { status: 404 })
    this.room ??= new Room(at.room)
    const room = this.room
    const pair = new WebSocketPair()
    const ws = pair[1]
    ws.accept()
    // binary messages as ArrayBuffers (newer compatibility dates default to Blobs).
    ws.binaryType = "arraybuffer"
    const side: Side = at.side
    // what the room sends goes as an ArrayBuffer of exactly its bytes: workerd sends a view's buffer, not the view.
    const sock: RelaySocket = {
      send: (d) =>
        ws.send(typeof d === "string" ? d : (d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength) as ArrayBuffer)),
      close: (code, reason) => ws.close(code, reason),
    }
    // messages from one socket are handled in order: registering is async.
    let queue = Promise.resolve()
    ws.addEventListener("message", (e) => {
      // copied now: the event's buffer isn't the relay's to keep once this returns, and the queue reads it later.
      const raw = e.data
      const data = typeof raw === "string" || raw instanceof Blob ? raw : new Uint8Array(raw).slice()
      queue = queue
        .then(async () => received(room, side, sock, data instanceof Blob ? new Uint8Array(await data.arrayBuffer()) : data))
        .catch(() => ws.close(1011, "relay error"))
    })
    ws.addEventListener("close", (e) => closed(room, side, sock, e.code, e.reason))
    ws.addEventListener("error", () => closed(room, side, sock, 1006, ""))
    opened(room, side, sock)
    return new Response(null, { status: 101, webSocket: pair[0] } as ResponseInit)
  }
}
