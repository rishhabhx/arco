/** the daemon's requests about remote access: signing a device in, the listener, and the devices paired with it. */
import type { Daemon } from "../../daemon.ts"
import { ArcoError } from "../../protocol.ts"
import { saveRemote } from "../../platform/config.ts"
import { challengeText, thumbprint, verify } from "../../remote/keys.ts"
import { GRANTS, parseScopes, type Scope } from "../../remote/scopes.ts"
import { RelayLink } from "../../remote/relay.ts"
import { relayBase } from "../../remote/relay-wire.ts"
import { redeemPairing, startRemote } from "../../remote/server.ts"
import { type Conn, type Handler, log } from "../shared.ts"
import { fromB64url, sendPush, validEndpoint, vapidKey } from "../../remote/push.ts"
import { cleanLabel } from "../../remote/devices.ts"
import { onDrain } from "../flow.ts"
import { tailscaleServe, tailscaleUnserve } from "../../remote/tailscale.ts"
import os from "node:os"

const AUTH_FAILURES = 3

/** the port to listen on: ARCO_REMOTE_PORT (tests give 0, any free port) or the config's. */
function portOf(d: Daemon): number {
  const env = process.env.ARCO_REMOTE_PORT
  return env !== undefined && /^\d+$/.test(env) ? Number(env) : d.config().remote.port
}

/** start the listener if it isn't running; its error is kept (a port taken) rather than stopping the daemon. */
export function startListening(d: Daemon) {
  if (d.remote) return
  // the identity key exists before anyone asks /health for it.
  void d.devices.identity().catch((e) => log(`remote: host key: ${(e as Error).message}`))
  const { bind } = d.config().remote
  try {
    const server = startRemote(
      {
        devices: d.devices,
        label: () => os.hostname(),
        relay: () => d.config().remote.relay || null,
        connect: (socket, nonce) => {
          const conn = d.addConn(socket, { kind: "pending", nonce, failures: 0 })
          d.send(conn, {
            t: "evt",
            event: "auth.challenge",
            data: { nonce, hostId: d.devices.hostId() },
          })
          return conn
        },
        onBytes: (conn, bytes) => d.onBytes(conn, bytes),
        onClose: (conn) => d.closeConn(conn),
        onDrain: (conn) => onDrain(conn),
        log,
      },
      { hostname: bind, port: portOf(d) },
    )
    d.remote = {
      port: server.port ?? portOf(d),
      hostname: bind,
      stop: (closeActive) => void server.stop(closeActive),
    }
    d.remoteError = null
    log(`remote: listening on ${bind}:${d.remote.port}`)
  } catch (e) {
    d.remoteError = (e as Error).message
    log("remote: could not listen", d.remoteError)
  }
  syncRelay(d)
}

/** connect to the relay the config names (again, when it changed); none named, the link stops. */
export function syncRelay(d: Daemon) {
  const url = d.config().remote.enabled ? d.config().remote.relay : ""
  if (d.relay?.url === url) return
  d.relay?.stop()
  d.relay = null
  if (!url) return
  d.relay = new RelayLink(url, {
    hostId: () => d.devices.hostId(),
    identity: () => d.devices.identity(),
    deviceKey: (id) => d.devices.active(id)?.publicKey ?? null,
    pair: async (secret, publicKey, o) => {
      const relay = () => d.config().remote.relay || null
      const a = await redeemPairing(
        { devices: d.devices, relay, log, label: () => os.hostname() },
        { secret, publicKey, ...o },
        "relay",
      )
      return a.status === 200 ? { ok: true, ...a.body } : { ok: false, ...a.body }
    },
    connect: (socket, deviceId) => {
      const device = d.devices.active(deviceId)!
      const conn = d.addConn(socket, {
        kind: "device",
        deviceId: device.id,
        label: device.label,
        scopes: device.scopes,
      })
      d.devices.seen(device.id)
      log("remote", `signed in ${device.id} (${device.label}) through the relay`)
      return conn
    },
    onBytes: (conn, bytes) => d.onBytes(conn, bytes),
    onClose: (conn) => d.closeConn(conn),
    log,
  })
  d.relay.start()
}

export function stopListening(d: Daemon) {
  d.relay?.stop()
  d.relay = null
  if (!d.remote) return
  d.remote.stop(true)
  d.remote = null
  for (const c of [...d.conns]) if (c.principal.kind !== "local") c.socket.destroy()
  log("remote: stopped listening")
}

/** where a device on this machine (or at the end of a tunnel to it) reaches the listener. */
function urlsOf(d: Daemon): string[] {
  if (!d.remote) return []
  const host = d.remote.hostname === "0.0.0.0" || d.remote.hostname === "::" ? "127.0.0.1" : d.remote.hostname
  const here = `http://${host.includes(":") ? `[${host}]` : host}:${d.remote.port}`
  const pub = d.config().remote.publicUrl
  return pub ? [pub, here] : [here]
}

/** where pairing links point: an address of your own, then a relay that serves the web app, then this machine. */
function linkBases(d: Daemon): string[] {
  const urls = urlsOf(d)
  const relay = d.relay?.state()
  if (!relay?.web) return urls
  const own = d.config().remote.publicUrl ? 1 : 0
  return [...urls.slice(0, own), relay.url, ...urls.slice(own)]
}

function status(d: Daemon) {
  return {
    enabled: d.config().remote.enabled,
    listening: Boolean(d.remote),
    port: d.remote?.port ?? null,
    bind: d.config().remote.bind,
    publicUrl: d.config().remote.publicUrl || null,
    tailscale: d.config().remote.tailscale,
    urls: urlsOf(d),
    error: d.remoteError,
    hostId: d.devices.hostId(),
    connected: [...d.conns].flatMap((c) => (c.principal.kind === "device" ? [c.principal.deviceId] : [])),
    /** the relay devices reach this host through: whether it's connected there, and why not. */
    relay: d.relay?.state() ?? null,
  }
}

function scopesOf(p: { scope?: unknown; scopes?: unknown }): Scope[] {
  if (p.scopes !== undefined) {
    const s = parseScopes(p.scopes)
    if (!s) throw new ArcoError("invalid_arguments", "scopes are some of read, operate, terminal, admin.")
    return s
  }
  const name = p.scope === undefined ? "operate" : String(p.scope)
  const grant = GRANTS[name]
  if (!grant) throw new ArcoError("invalid_arguments", `--scope is one of ${Object.keys(GRANTS).join(", ")}.`)
  return grant
}

export function remoteHandlers(d: Daemon) {
  return {
    // a device answers the host's challenge with its key: from then on the connection is that device's.
    auth: async (conn, p: { deviceId?: string; signature?: string }) => {
      const pr = conn.principal
      if (pr.kind !== "pending") throw new ArcoError("invalid_arguments", "This connection is already signed in.")
      const device = typeof p.deviceId === "string" ? d.devices.active(p.deviceId) : null
      const ok =
        device !== null &&
        typeof p.signature === "string" &&
        (await verify(device.publicKey, challengeText(d.devices.hostId(), pr.nonce, device.id), p.signature))
      if (!ok || !device) {
        pr.failures++
        if (pr.failures >= AUTH_FAILURES) setTimeout(() => conn.socket.destroy(), 10)
        throw new ArcoError(
          "unauthorized",
          "This device isn't paired with this host, was revoked, or signed the wrong challenge. Pair it again: arco pair",
        )
      }
      conn.principal = { kind: "device", deviceId: device.id, label: device.label, scopes: device.scopes }
      d.devices.seen(device.id)
      log("remote", `signed in ${device.id} (${device.label})`)
      return {
        hostId: d.devices.hostId(),
        hostKey: (await d.devices.identity()).publicJwk,
        relay: d.config().remote.relay || null,
        deviceId: device.id,
        label: device.label,
        scopes: device.scopes,
      }
    },
    "remote.status": () => status(d),
    /**
     * turn the listener on or off (kept in config.toml), and say where devices reach it from elsewhere: tailscale
     * (arco sets up tailscale serve, and takes it down when it's turned off) or an address of your own.
     */
    "remote.set": async (
      _c,
      p: { enabled?: boolean; tailscale?: boolean; publicUrl?: string | null; relay?: string | null },
    ) => {
      if (p.enabled === undefined && p.tailscale === undefined && p.publicUrl === undefined && p.relay === undefined)
        throw new ArcoError("invalid_arguments", "Say enabled, tailscale, publicUrl or relay.")
      if (p.relay) {
        try {
          relayBase(p.relay)
        } catch {
          throw new ArcoError("invalid_arguments", `${p.relay} isn't a relay's address (https://…).`)
        }
        saveRemote({ relay: p.relay.replace(/\/+$/, "") })
      } else if (p.relay !== undefined) saveRemote({ relay: "" })
      if (p.publicUrl) {
        let u: URL
        try {
          u = new URL(p.publicUrl)
        } catch {
          throw new ArcoError("invalid_arguments", `${p.publicUrl} isn't an address (https://…).`)
        }
        if (u.protocol !== "https:" && u.protocol !== "http:")
          throw new ArcoError("invalid_arguments", "The address is http(s)://…")
      }
      const was = d.config().remote
      const enabled = p.enabled ?? (p.tailscale || p.publicUrl || p.relay ? true : was.enabled)
      if (enabled) {
        saveRemote({ enabled: true })
        d.cfg.at = 0
        startListening(d)
      }
      if (p.tailscale === true) {
        if (!d.remote) throw new ArcoError("remote_unavailable", `arco couldn't listen: ${d.remoteError}`)
        saveRemote({ publicUrl: await tailscaleServe(d.remote.port), tailscale: true })
      } else if (p.publicUrl !== undefined) {
        if (was.tailscale) await tailscaleUnserve()
        saveRemote({ publicUrl: (p.publicUrl ?? "").replace(/\/+$/, ""), tailscale: false })
      } else if (p.tailscale === false && was.tailscale) {
        await tailscaleUnserve()
        saveRemote({ publicUrl: "", tailscale: false })
      }
      if (!enabled) {
        if (was.tailscale) await tailscaleUnserve()
        saveRemote({ enabled: false, ...(was.tailscale ? { publicUrl: "", tailscale: false } : {}) })
        stopListening(d)
      }
      d.cfg.at = 0
      syncRelay(d)
      return status(d)
    },
    "devices.list": () => {
      const live = new Set(status(d).connected)
      return d.devices.list().map((x) => ({ ...x, connected: live.has(x.id) }))
    },
    // a one-time pairing; turns the listener on, since a device is about to connect.
    "devices.pair": async (_c, p: { scope?: string; scopes?: string[]; label?: string; ttlMinutes?: number }) => {
      const scopes = scopesOf(p)
      const ttl = p.ttlMinutes === undefined ? undefined : Number(p.ttlMinutes)
      if (ttl !== undefined && !(ttl >= 1 && ttl <= 60))
        throw new ArcoError("invalid_arguments", "A pairing lasts 1 to 60 minutes.")
      if (!d.config().remote.enabled) {
        saveRemote({ enabled: true })
        d.cfg.at = 0
      }
      startListening(d)
      if (!d.remote)
        throw new ArcoError(
          "remote_unavailable",
          `arco couldn't listen for devices: ${d.remoteError ?? "unknown error"}. Choose another port in config.toml's [remote].`,
        )
      const label = p.label === undefined ? null : cleanLabel(p.label, "device")
      const { secret, expiresAt } = await d.devices.createPairing(scopes, label, ttl ? ttl * 60_000 : undefined)
      const hostId = d.devices.hostId()
      // with a relay, a device that can't reach these addresses pairs through it, checking the host's key by its
      // thumbprint. all of it in the fragment: never sent to a server.
      const relay = d.config().remote.relay
      const via = relay
        ? `&relay=${encodeURIComponent(relay)}&key=${await thumbprint((await d.devices.identity()).publicJwk)}`
        : ""
      return {
        secret,
        expiresAt,
        hostId,
        scopes,
        // a relay serving the web app comes first after an address of your own: a phone anywhere opens it.
        urls: linkBases(d).map((u) => `${u}/#pair=${secret}&host=${hostId}${via}`),
      }
    },
    // a revoked device can't sign in again, and its connections close now.
    "devices.revoke": (_c, p: { id?: string }) => {
      const id = String(p.id ?? "")
      if (!d.devices.get(id)) throw new ArcoError("not_found", `No device ${id}.`, "arco devices")
      const revoked = d.devices.revoke(id)
      for (const c of [...d.conns]) if (c.principal.kind === "device" && c.principal.deviceId === id) c.socket.destroy()
      return { id, revoked }
    },
    "devices.rename": (_c, p: { id?: string; label?: string }) => {
      const id = String(p.id ?? "")
      if (typeof p.label !== "string" || !p.label.trim())
        throw new ArcoError("invalid_arguments", "Give the device a name.")
      if (!d.devices.rename(id, p.label)) throw new ArcoError("not_found", `No device ${id}.`, "arco devices")
      return d.devices.get(id)
    },
    // web push: a paired browser subscribes with this host's key; what it gets is the daemon's notices.
    "push.key": async () => ({ publicKey: (await vapidOf(d)).publicKey }),
    "push.subscribe": (c, p: { endpoint?: string; p256dh?: string; auth?: string }) => {
      const device = pushDevice(c)
      const endpoint = String(p.endpoint ?? "")
      if (!validEndpoint(endpoint)) throw new ArcoError("invalid_arguments", "A push endpoint is an https address.")
      if (fromB64url(String(p.p256dh ?? "")).length !== 65 || fromB64url(String(p.auth ?? "")).length !== 16)
        throw new ArcoError("invalid_arguments", "That push subscription's keys aren't P-256 and a 16-byte secret.")
      d.push.add(device, { endpoint, p256dh: String(p.p256dh), auth: String(p.auth) })
      return { subscribed: true, count: d.push.list(device).length }
    },
    "push.unsubscribe": (c, p: { endpoint?: string }) => {
      const device = pushDevice(c)
      return { removed: d.push.remove(String(p.endpoint ?? ""), device) }
    },
    // a test notification to this device's browsers, now: says how each went.
    "push.test": async (c) => {
      const device = pushDevice(c)
      const subs = d.push.list(device)
      if (!subs.length)
        throw new ArcoError("not_found", "This device hasn't turned on notifications here.", "arco devices")
      const vapid = await vapidOf(d)
      const results = []
      for (const s of subs) {
        const r = await sendPush(vapid, s, {
          title: "arco",
          body: "Notifications from this host reach this device.",
          url: null,
          tag: "test",
        })
        if (r === "gone") d.push.remove(s.endpoint)
        results.push({ endpoint: new URL(s.endpoint).host, result: r })
      }
      return { results }
    },
  } satisfies Record<string, Handler>
}

export const vapidOf = (d: Daemon) => (d.vapid ??= vapidKey(d.store.db))

/** push subscriptions are a paired device's own; this machine's own clients have the desktop's notifications. */
function pushDevice(c: Conn): string {
  if (c.principal.kind !== "device")
    throw new ArcoError("not_a_device", "Push notifications are for paired devices; this machine gets desktop ones.")
  return c.principal.deviceId
}
