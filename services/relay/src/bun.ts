/**
 * the relay on Bun: rooms in memory, one process. for tests, and for anyone running their own relay
 * (`bun services/relay/src/bun.ts --port 8787`); arco's hosted relay runs the same rooms on Cloudflare (worker.ts).
 *
 *   GET  /health                         who this is
 *   WS   /host?room=<thumbprint>          a host's control connection: a challenge, then {t:"register"}
 *   WS   /connect?room=<thumbprint>       a device, for that host
 *   WS   /stream?room=<thumbprint>&stream=<id>   the host joining a device's stream
 */
import type { Server } from "bun"
import { CLOSE, LIMITS, RELAY_VERSION, Room } from "./room.ts"

type Data =
  | { kind: "host"; room: string; nonce: string; registered: boolean }
  | { kind: "device"; room: string; stream: string | null }
  | { kind: "stream"; room: string; stream: string; joined: boolean }

const ROOM = /^[A-Za-z0-9_-]{43}$/

export function startRelay(opts: { port?: number; hostname?: string } = {}) {
  const rooms = new Map<string, Room>()
  const roomOf = (name: string) => {
    let r = rooms.get(name)
    if (!r) rooms.set(name, (r = new Room(name)))
    return r
  }
  const tidy = (name: string) => {
    const r = rooms.get(name)
    if (r && !r.online && r.streamCount === 0) rooms.delete(name)
  }
  const nonce = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))))

  const server: Server<Data> = Bun.serve<Data>({
    port: opts.port ?? 8787,
    hostname: opts.hostname ?? "127.0.0.1",
    fetch(req, srv) {
      const url = new URL(req.url)
      if (url.pathname === "/health") return Response.json({ app: "arco-relay", version: RELAY_VERSION })
      const room = url.searchParams.get("room") ?? ""
      if (!ROOM.test(room)) return new Response("no such room\n", { status: 404 })
      let data: Data | null = null
      if (url.pathname === "/host") data = { kind: "host", room, nonce: nonce(), registered: false }
      else if (url.pathname === "/connect") data = { kind: "device", room, stream: null }
      else if (url.pathname === "/stream") data = { kind: "stream", room, stream: url.searchParams.get("stream") ?? "", joined: false }
      if (!data) return new Response("not found\n", { status: 404 })
      return srv.upgrade(req, { data }) ? undefined : new Response("a WebSocket is expected here\n", { status: 426 })
    },
    websocket: {
      maxPayloadLength: LIMITS.message,
      open(ws) {
        const d = ws.data
        if (d.kind === "host") ws.send(JSON.stringify({ t: "challenge", nonce: d.nonce, v: RELAY_VERSION }))
        else if (d.kind === "device") {
          d.stream = roomOf(d.room).openStream(ws)
          if (!d.stream) tidy(d.room)
        } else if (rooms.get(d.room)?.joinStream(d.stream, ws)) d.joined = true
        else ws.close(CLOSE.refused, "no such stream")
      },
      async message(ws, msg) {
        const d = ws.data
        const data = typeof msg === "string" ? msg : new Uint8Array(msg)
        if (d.kind === "device") {
          if (d.stream) rooms.get(d.room)?.fromDevice(d.stream, data)
          return
        }
        if (d.kind === "stream") {
          if (d.joined) rooms.get(d.room)?.fromHost(d.stream, data)
          return
        }
        // a host's control connection says one thing: who it is.
        if (d.registered || typeof msg !== "string") return
        let m: any = null
        try {
          m = JSON.parse(msg)
        } catch {}
        if (m?.t !== "register" || !(await roomOf(d.room).register(ws, d.nonce, m))) {
          ws.close(CLOSE.refused, "that isn't this room's host key")
          tidy(d.room)
          return
        }
        d.registered = true
      },
      close(ws, code, reason) {
        const d = ws.data
        const r = rooms.get(d.room)
        if (!r) return
        if (d.kind === "host") r.controlClosed(ws)
        // only a socket that is a stream's side ends it: one refused (a second join) leaves it be.
        // the other side hears why, when it was arco's own reason (a refused device, a handshake gone wrong).
        else if (d.kind === "device" ? d.stream : d.joined)
          code >= 4000 && code < 5000 ? r.end(d.stream!, code, reason) : r.end(d.stream!)
        tidy(d.room)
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
  const at = process.argv.indexOf("--port")
  const r = startRelay({ port: at > 0 ? Number(process.argv[at + 1]) : undefined, hostname: process.env.HOST })
  console.log(`arco relay on ${r.url}`)
}
