/**
 * arco serve: the daemon's listener for paired devices. one WebSocket is one connection as the local socket's are,
 * each binary message one frame (spec/protocol.md); before anything else the device signs the host's challenge
 * (the auth request). HTTP answers only what a device needs before it is signed in: who this host is (/health) and
 * redeeming a pairing (/pair).
 */
import type { Server, ServerWebSocket } from "bun"
import { VERSION } from "../version.ts"
import { PROTOCOL_VERSION } from "../protocol.ts"
import type { Conn, ConnSocket } from "../daemon/shared.ts"
import type { Devices } from "./devices.ts"
import { randomId } from "./keys.ts"

export interface RemoteHost {
  devices: Devices
  label(): string
  /** the address devices reach the listener by from elsewhere (a page served there may open a socket). */
  publicUrl(): string
  /** a new connection from a device, pending until it signs in; its bytes go to `onBytes`, its end to `onClose`. */
  connect(socket: ConnSocket, nonce: string): Conn
  onBytes(conn: Conn, bytes: Uint8Array): void
  onClose(conn: Conn): void
  /** a connection that was behind sent on what it held. */
  onDrain(conn: Conn): void
  log(...msg: unknown[]): void
}

type WsData = { conn: Conn | null; nonce: string }

const PAIR_FAILURES_PER_MINUTE = 20
const MAX_BODY = 8192

/** what a device reads before signing in: enough to know it reached the host it paired with, nothing private. */
export function health(host: RemoteHost) {
  return {
    app: "arco",
    hostId: host.devices.hostId(),
    label: host.label(),
    version: VERSION,
    protocol: PROTOCOL_VERSION,
  }
}

/**
 * a browser's page may only open a socket to the host that served it (its own Host, or the public address a proxy
 * like tailscale serve forwards from); programs send no Origin.
 */
export function originAllowed(req: Request, publicUrl = ""): boolean {
  const origin = req.headers.get("origin")
  if (!origin) return true
  try {
    const o = new URL(origin)
    if (o.host === req.headers.get("host")) return true
    return publicUrl !== "" && o.origin === new URL(publicUrl).origin
  } catch {
    return false
  }
}

export function startRemote(host: RemoteHost, opts: { hostname: string; port: number }): Server<WsData> {
  let failures: number[] = []
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" },
    })

  return Bun.serve<WsData>({
    hostname: opts.hostname,
    port: opts.port,
    async fetch(req, server) {
      const url = new URL(req.url)
      if (url.pathname === "/ws") {
        if (!originAllowed(req, host.publicUrl())) return json(403, { reason: "origin_refused" })
        if (server.upgrade(req, { data: { conn: null, nonce: randomId(24) } })) return undefined
        return json(400, { reason: "websocket_expected" })
      }
      if (url.pathname === "/health" && req.method === "GET") return json(200, health(host))
      if (url.pathname === "/pair" && req.method === "POST") {
        const now = Date.now()
        failures = failures.filter((t) => now - t < 60_000)
        if (failures.length >= PAIR_FAILURES_PER_MINUTE)
          return json(429, { reason: "too_many_attempts", message: "Too many pairing attempts. Wait a minute." })
        const text = await req.text()
        let body: Record<string, unknown> = {}
        try {
          if (text.length > MAX_BODY) throw new Error("too large")
          body = JSON.parse(text)
        } catch {
          failures.push(now)
          return json(400, { reason: "invalid_arguments", message: "Send JSON: secret, publicKey, label." })
        }
        const device = await host.devices.redeem(body.secret, body.publicKey, {
          label: body.label,
          platform: body.platform,
          via: "pairing",
        })
        if (device === "key_in_use")
          return json(409, { reason: "key_in_use", message: "This device's key is already paired with this host." })
        if (!device) {
          failures.push(now)
          return json(401, {
            reason: "pairing_invalid",
            message: "That pairing is unknown, used or expired. Make a new one on the host: arco pair",
          })
        }
        host.log("remote", `paired ${device.id} (${device.label}) with ${device.scopes.join(",")}`)
        return json(200, {
          hostId: host.devices.hostId(),
          deviceId: device.id,
          label: device.label,
          scopes: device.scopes,
        })
      }
      if (url.pathname === "/" && req.method === "GET")
        return new Response("arco is running here. Pair a device with: arco pair\n", {
          headers: { "content-type": "text/plain; charset=utf-8" },
        })
      return json(404, { reason: "not_found" })
    },
    websocket: {
      maxPayloadLength: 64 * 1024 * 1024,
      idleTimeout: 120,
      sendPings: true,
      open(ws: ServerWebSocket<WsData>) {
        const socket: ConnSocket = {
          write: (data) => ws.send(data),
          get destroyed() {
            return ws.readyState !== 1
          },
          destroy: () => ws.close(),
          buffered: () => ws.getBufferedAmount(),
        }
        ws.data.conn = host.connect(socket, ws.data.nonce)
      },
      message(ws: ServerWebSocket<WsData>, msg: string | Buffer) {
        const conn = ws.data.conn
        if (!conn) return
        // frames are binary; a text message isn't one.
        if (typeof msg === "string") return ws.close(1003, "binary frames only")
        host.onBytes(conn, new Uint8Array(msg.buffer, msg.byteOffset, msg.byteLength))
      },
      drain(ws: ServerWebSocket<WsData>) {
        if (ws.data.conn) host.onDrain(ws.data.conn)
      },
      close(ws: ServerWebSocket<WsData>) {
        if (ws.data.conn) host.onClose(ws.data.conn)
      },
    },
  })
}
