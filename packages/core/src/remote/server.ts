/**
 * arco serve: the daemon's listener for paired devices. one WebSocket is one connection as the local socket's are,
 * each binary message whole frames (spec/protocol.md); before anything else the device signs the host's challenge
 * (the auth request). HTTP answers only what a device needs before it is signed in: who this host is (/health),
 * redeeming a pairing (/pair), and the web app's files.
 *
 * any page may call /health and /pair and open a socket (CORS, no Origin check): one device's app talks to all its
 * hosts, which are on other addresses. nothing here rides on ambient credentials (no cookies, no tokens): a socket
 * does nothing until a device signs its challenge with a key no page can read but the one that made it.
 */
import type { Server, ServerWebSocket } from "bun"
import { VERSION } from "../version.ts"
import { PROTOCOL_VERSION } from "../protocol.ts"
import type { Conn, ConnSocket } from "../daemon/shared.ts"
import type { Devices } from "./devices.ts"
import { randomId } from "./keys.ts"
import { webAppResponse } from "./webapp.ts"

export interface RemoteHost {
  devices: Devices
  label(): string
  /** the relay this host is reached through, when one is set. */
  relay(): string | null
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
    /** the host's identity key: a device keeps it, to know this host through a relay. */
    hostKey: host.devices.publicKey(),
    /** where a device reaches it when its address can't be: a relay, end to end with hostKey. */
    relay: host.relay(),
    label: host.label(),
    version: VERSION,
    protocol: PROTOCOL_VERSION,
  }
}

/**
 * a device's pairing request (its secret, its key's public half, what it calls itself) redeemed: what it's told,
 * the same over /pair and through a relay.
 */
export async function redeemPairing(
  host: Pick<RemoteHost, "devices" | "relay" | "log" | "label">,
  body: Record<string, unknown>,
  via: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const device = await host.devices.redeem(body.secret, body.publicKey, {
    label: body.label,
    platform: body.platform,
    via,
  })
  if (device === "key_in_use")
    return {
      status: 409,
      body: { reason: "key_in_use", message: "This device's key is already paired with this host." },
    }
  if (!device)
    return {
      status: 401,
      body: {
        reason: "pairing_invalid",
        message: "That pairing is unknown, used or expired. Make a new one on the host: arco pair",
      },
    }
  host.log(
    "remote",
    `paired ${device.id} (${device.label}) with ${device.scopes.join(",")}${via === "relay" ? " through the relay" : ""}`,
  )
  return {
    status: 200,
    body: {
      hostId: host.devices.hostId(),
      hostKey: (await host.devices.identity()).publicJwk,
      /** what the host calls itself, for a device that couldn't ask /health (pairing through a relay). */
      hostLabel: host.label(),
      relay: host.relay(),
      deviceId: device.id,
      label: device.label,
      scopes: device.scopes,
    },
  }
}

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST",
  "access-control-allow-headers": "content-type",
  "access-control-max-age": "600",
}

export function startRemote(host: RemoteHost, opts: { hostname: string; port: number }): Server<WsData> {
  let failures: number[] = []
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: {
        "content-type": "application/json",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        ...CORS,
      },
    })

  return Bun.serve<WsData>({
    hostname: opts.hostname,
    port: opts.port,
    async fetch(req, server) {
      const url = new URL(req.url)
      if (url.pathname === "/ws") {
        if (server.upgrade(req, { data: { conn: null, nonce: randomId(24) } })) return undefined
        return json(400, { reason: "websocket_expected" })
      }
      if ((url.pathname === "/health" || url.pathname === "/pair") && req.method === "OPTIONS")
        return new Response(null, { status: 204, headers: CORS })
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
        const answer = await redeemPairing(host, body, "pairing")
        if (answer.status === 401) failures.push(now)
        return json(answer.status, answer.body)
      }
      if (req.method === "GET") {
        const page = webAppResponse(url.pathname)
        if (page) return page
        if (url.pathname === "/")
          return new Response("arco is running here. Pair a device with: arco pair\n", {
            headers: { "content-type": "text/plain; charset=utf-8" },
          })
      }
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
