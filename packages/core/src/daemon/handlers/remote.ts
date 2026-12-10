/** the daemon's requests about remote access: signing a device in, the listener, and the devices paired with it. */
import type { Daemon } from "../../daemon.ts"
import { ArcoError } from "../../protocol.ts"
import { saveRemote } from "../../platform/config.ts"
import { challengeText, verify } from "../../remote/keys.ts"
import { GRANTS, parseScopes, type Scope } from "../../remote/scopes.ts"
import { startRemote } from "../../remote/server.ts"
import { type Handler, log } from "../shared.ts"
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
  const { bind } = d.config().remote
  try {
    const server = startRemote(
      {
        devices: d.devices,
        label: () => os.hostname(),
        publicUrl: () => d.config().remote.publicUrl,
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
}

export function stopListening(d: Daemon) {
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
      return { hostId: d.devices.hostId(), deviceId: device.id, label: device.label, scopes: device.scopes }
    },
    "remote.status": () => status(d),
    /**
     * turn the listener on or off (kept in config.toml), and say where devices reach it from elsewhere: tailscale
     * (arco sets up tailscale serve, and takes it down when it's turned off) or an address of your own.
     */
    "remote.set": async (_c, p: { enabled?: boolean; tailscale?: boolean; publicUrl?: string | null }) => {
      if (p.enabled === undefined && p.tailscale === undefined && p.publicUrl === undefined)
        throw new ArcoError("invalid_arguments", "Say enabled, tailscale or publicUrl.")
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
      const enabled = p.enabled ?? (p.tailscale || p.publicUrl ? true : was.enabled)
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
      return {
        secret,
        expiresAt,
        hostId,
        scopes,
        urls: urlsOf(d).map((u) => `${u}/#pair=${secret}&host=${hostId}`),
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
  } satisfies Record<string, Handler>
}
