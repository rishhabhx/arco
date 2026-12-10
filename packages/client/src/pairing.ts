/**
 * pairing a device with a host from the link arco pair prints (<listener>/#pair=<secret>&host=<hostId>): check who
 * answers there before anything is sent, make this device's key if it has none (never exportable where the
 * platform allows), redeem the secret with the key's public half, and keep the host.
 */
import { exportPublic, isPublicJwk, newKeyPair } from "@arco/core/remote/keys"
import type { ClientStorage, DeviceKey, HostRecord } from "./storage.ts"

export class PairingError extends Error {
  constructor(
    readonly reason: string,
    message: string,
  ) {
    super(message)
  }
}

export interface PairingLink {
  base: string
  secret: string
  hostId: string | null
}

export function parsePairingLink(link: string): PairingLink | null {
  let u: URL
  try {
    u = new URL(link)
  } catch {
    return null
  }
  const frag = new URLSearchParams(u.hash.replace(/^#/, ""))
  const secret = frag.get("pair")
  if (!secret || (u.protocol !== "http:" && u.protocol !== "https:")) return null
  return { base: `${u.protocol}//${u.host}`, secret, hostId: frag.get("host") }
}

export interface Health {
  hostId: string
  label: string
  version: string
  protocol: number
}

export async function health(url: string): Promise<Health> {
  let res: Response
  try {
    res = await fetch(`${url}/health`, { signal: AbortSignal.timeout(10_000) })
  } catch (e) {
    throw new PairingError("host_unreachable", `Couldn't reach ${url}: ${(e as Error).message}.`)
  }
  const b = (await res.json().catch(() => null)) as Record<string, any> | null
  if (!res.ok || b?.app !== "arco" || typeof b.hostId !== "string")
    throw new PairingError("host_unreachable", `${url} isn't an arco host.`)
  return {
    hostId: b.hostId,
    label: String(b.label ?? "host"),
    version: String(b.version),
    protocol: Number(b.protocol),
  }
}

/** this device's key: the one kept, or a new one (its private half not exportable). */
export async function ensureKey(storage: ClientStorage): Promise<DeviceKey> {
  const kept = await storage.loadKey()
  if (kept) return kept
  const pair = await newKeyPair(false)
  const key = { privateKey: pair.privateKey, publicJwk: await exportPublic(pair.publicKey) }
  await storage.saveKey(key)
  return key
}

export async function pair(
  link: string,
  storage: ClientStorage,
  opts: { label?: string; platform?: string; url?: string } = {},
): Promise<HostRecord> {
  const parsed = parsePairingLink(link)
  if (!parsed) throw new PairingError("invalid_link", "That isn't a pairing link. On the host, arco pair prints one.")
  const url = (opts.url ?? parsed.base).replace(/\/+$/, "")
  const who = await health(url)
  if (parsed.hostId && who.hostId !== parsed.hostId)
    throw new PairingError("host_mismatch", `${url} answers as another host than the link's. Nothing was sent.`)
  const key = await ensureKey(storage)
  let res: Response
  try {
    res = await fetch(`${url}/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        secret: parsed.secret,
        publicKey: key.publicJwk,
        label: opts.label ?? "device",
        platform: opts.platform,
      }),
      signal: AbortSignal.timeout(15_000),
    })
  } catch (e) {
    throw new PairingError("host_unreachable", `Couldn't reach ${url}: ${(e as Error).message}.`)
  }
  const b = (await res.json().catch(() => ({}))) as Record<string, any>
  if (!res.ok) throw new PairingError(String(b.reason ?? "pairing_failed"), String(b.message ?? res.statusText))
  if (b.hostId !== who.hostId)
    throw new PairingError("host_mismatch", `${url} answered as another host than it said it was.`)
  const host: HostRecord = {
    hostId: who.hostId,
    label: who.label,
    url,
    deviceId: String(b.deviceId),
    scopes: b.scopes ?? [],
    addedAt: Date.now(),
    hostKey: isPublicJwk(b.hostKey) ? b.hostKey : null,
    relay: typeof b.relay === "string" ? b.relay : null,
  }
  const hosts = (await storage.loadHosts()).filter((h) => h.hostId !== host.hostId)
  await storage.saveHosts([...hosts, host])
  return host
}
