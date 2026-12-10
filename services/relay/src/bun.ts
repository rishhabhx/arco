/**
 * the relay on Bun: rooms in memory, one process. for tests, and for anyone running their own relay
 * (`bun services/relay/src/bun.ts --port 8787 [--web apps/web/dist/arco-web]`); arco's hosted relay runs the same rooms on Cloudflare (worker.ts).
 * the paths are relay-wire.ts's (in core); what each connection does is endpoint.ts's.
 */
import type { Server } from "bun"
import { closed, health, opened, received, type Side, sideOf } from "./endpoint.ts"
import { LIMITS, Room } from "./room.ts"
import { webAppResponse } from "@arco/core/remote/webapp"

type Data = { room: string; side: Side }

export function startRelay(opts: { port?: number; hostname?: string; web?: string | null } = {}) {
  const rooms = new Map<string, Room>()
  const roomOf = (name: string) => {
    let r = rooms.get(name)
    if (!r) rooms.set(name, (r = new Room(name)))
    return r
  }
  // a room with no host and no streams is forgotten.
  const tidy = (name: string) => {
    const r = rooms.get(name)
    if (r && !r.online && r.streamCount === 0) rooms.delete(name)
  }

  const server: Server<Data> = Bun.serve<Data>({
    port: opts.port ?? 8787,
    hostname: opts.hostname ?? "127.0.0.1",
    fetch(req, srv) {
      const url = new URL(req.url)
      if (url.pathname === "/health") return Response.json(health(Boolean(opts.web)))
      const data = sideOf(url)
      if (!data) {
        // the web app, when this relay serves it: a phone opens a pairing link here.
        const page = opts.web && req.method === "GET" ? webAppResponse(url.pathname, opts.web) : null
        return page ?? new Response("not found\n", { status: 404 })
      }
      return srv.upgrade(req, { data }) ? undefined : new Response("a WebSocket is expected here\n", { status: 426 })
    },
    websocket: {
      maxPayloadLength: LIMITS.message,
      open(ws) {
        opened(roomOf(ws.data.room), ws.data.side, ws)
        tidy(ws.data.room)
      },
      async message(ws, msg) {
        await received(roomOf(ws.data.room), ws.data.side, ws, typeof msg === "string" ? msg : new Uint8Array(msg))
      },
      close(ws, code, reason) {
        const r = rooms.get(ws.data.room)
        if (!r) return
        closed(r, ws.data.side, ws, code, reason)
        tidy(ws.data.room)
      },
    },
  })
  return {
    url: `http://${server.hostname}:${server.port}`,
    rooms,
    stop: () => server.stop(true),
  }
}

if (import.meta.main) {
  const arg = (name: string) => {
    const at = process.argv.indexOf(name)
    return at > 0 ? process.argv[at + 1] : undefined
  }
  // --web <dir>: the web app's build (apps/web/dist/arco-web, after bun run build:web) is served here too.
  const web = arg("--web")
  const r = startRelay({ port: arg("--port") ? Number(arg("--port")) : undefined, hostname: process.env.HOST, web })
  console.log(`arco relay on ${r.url}`)
}
