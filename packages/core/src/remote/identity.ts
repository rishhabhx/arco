/**
 * this machine as a device of other hosts: its key (one per arco home, used with every host) and the hosts it was
 * paired with (`arco hosts add`). the key's private half stays in a file only this user can read.
 */
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { ArcoError } from "../protocol.ts"
import { ensureDir, paths } from "../platform/paths.ts"
import { exportPublic, isPublicJwk, newKeyPair, type PublicJwk } from "./keys.ts"
import type { Scope } from "./scopes.ts"

export interface HostEntry {
  /** what it's called here: `arco --host <name>`. */
  name: string
  hostId: string
  /** where its listener is: http(s)://host:port, reached directly or through a tunnel. */
  url: string
  deviceId: string
  /** what the host calls itself (its machine's name). */
  label: string
  scopes: Scope[]
  addedAt: number
  /** the host's identity key, from pairing: what a relay route is checked against. */
  hostKey?: PublicJwk | null
}

const keyFile = () => path.join(paths.home, "device-key.json")
const hostsFile = () => path.join(paths.home, "hosts.json")

const ALG = { name: "ECDSA", namedCurve: "P-256" } as const

/** this machine's device key, made the first time it's needed. */
export async function deviceKey(): Promise<{ privateKey: CryptoKey; publicJwk: PublicJwk }> {
  const file = keyFile()
  if (existsSync(file)) {
    const saved = JSON.parse(readFileSync(file, "utf8")) as { private: JsonWebKey; public: PublicJwk }
    const privateKey = await crypto.subtle.importKey("jwk", saved.private, ALG, false, ["sign"])
    return { privateKey, publicJwk: saved.public }
  }
  const pair = await newKeyPair(true)
  const publicJwk = await exportPublic(pair.publicKey)
  ensureDir(paths.home)
  writeFileSync(
    file,
    JSON.stringify({ private: await crypto.subtle.exportKey("jwk", pair.privateKey), public: publicJwk }) + "\n",
    { mode: 0o600 },
  )
  if (process.platform !== "win32") chmodSync(file, 0o600)
  return { privateKey: pair.privateKey, publicJwk }
}

export function loadHosts(): HostEntry[] {
  try {
    const v = JSON.parse(readFileSync(hostsFile(), "utf8"))
    return Array.isArray(v) ? v : []
  } catch {
    return []
  }
}

export function saveHosts(hosts: HostEntry[]) {
  ensureDir(paths.home)
  writeFileSync(hostsFile(), JSON.stringify(hosts, null, 2) + "\n")
}

export function findHost(name: string): HostEntry {
  const hosts = loadHosts()
  const h = hosts.find((x) => x.name === name) ?? hosts.find((x) => x.hostId === name)
  if (!h)
    throw new ArcoError(
      "host_unknown",
      `No host called ${name}. Pair with it first: on that machine run arco pair, then here arco hosts add <url>.`,
      "arco hosts",
    )
  return h
}

/** a pairing link's parts: the listener's address, and the secret and host id in its fragment. */
export function parsePairingUrl(link: string): { base: string; secret: string; hostId: string | null } {
  let u: URL
  try {
    u = new URL(link)
  } catch {
    throw new ArcoError("invalid_arguments", "That isn't a pairing link. On the host, arco pair prints one.")
  }
  const frag = new URLSearchParams(u.hash.replace(/^#/, ""))
  const secret = frag.get("pair")
  if (!secret || (u.protocol !== "http:" && u.protocol !== "https:"))
    throw new ArcoError("invalid_arguments", "That link has no pairing in it. On the host, arco pair prints one.")
  return { base: `${u.protocol}//${u.host}`, secret, hostId: frag.get("host") }
}

/**
 * pair this machine with a host: redeem the link's secret with this machine's key, and keep the host as `name`.
 * `url` overrides where the host is reached (the link names the address the host sees, a tunnel's end may differ).
 */
export async function addHost(link: string, opts: { name?: string; url?: string } = {}): Promise<HostEntry> {
  const { base, secret, hostId } = parsePairingUrl(link)
  const url = (opts.url ?? base).replace(/\/+$/, "")
  // who answers there, before the secret goes: it must be the host the link names.
  const health = await hostHealth(url)
  if (hostId && health.hostId !== hostId)
    throw new ArcoError("host_mismatch", `${url} answers as another host than the link's. Nothing was sent.`)
  const { publicJwk } = await deviceKey()
  let res: Response
  try {
    res = await fetch(`${url}/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ secret, publicKey: publicJwk, label: os.hostname(), platform: process.platform }),
      signal: AbortSignal.timeout(15_000),
    })
  } catch (e) {
    throw new ArcoError("host_unreachable", `Couldn't reach ${url}: ${(e as Error).message}.`)
  }
  const body = (await res.json().catch(() => ({}))) as Record<string, any>
  if (!res.ok) throw new ArcoError(String(body.reason ?? "pairing_failed"), String(body.message ?? res.statusText))
  if (body.hostId !== health.hostId)
    throw new ArcoError("host_mismatch", `${url} answered as another host than it said it was. Nothing was saved.`)
  const hosts = loadHosts().filter((h) => h.hostId !== body.hostId)
  const name = uniqueName(opts.name ?? health.label, hosts)
  const entry: HostEntry = {
    name,
    hostId: String(body.hostId),
    url,
    deviceId: String(body.deviceId),
    label: health.label,
    scopes: body.scopes ?? [],
    addedAt: Date.now(),
    hostKey: isPublicJwk(body.hostKey) ? body.hostKey : null,
  }
  saveHosts([...hosts, entry])
  return entry
}

/** who a listener says it is (GET /health): an arco host, its id and name. */
export async function hostHealth(
  url: string,
): Promise<{ hostId: string; label: string; version: string; protocol: number }> {
  let res: Response
  try {
    res = await fetch(`${url}/health`, { signal: AbortSignal.timeout(10_000) })
  } catch (e) {
    throw new ArcoError("host_unreachable", `Couldn't reach ${url}: ${(e as Error).message}.`)
  }
  const body = (await res.json().catch(() => null)) as Record<string, any> | null
  if (!res.ok || body?.app !== "arco" || typeof body.hostId !== "string")
    throw new ArcoError("host_unreachable", `${url} isn't an arco host.`)
  return {
    hostId: body.hostId,
    label: String(body.label ?? "host"),
    version: String(body.version),
    protocol: Number(body.protocol),
  }
}

function uniqueName(want: string, hosts: HostEntry[]): string {
  const base =
    want
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "host"
  let name = base
  for (let i = 2; hosts.some((h) => h.name === name); i++) name = `${base}-${i}`
  return name
}

export function removeHost(name: string): HostEntry {
  const h = findHost(name)
  saveHosts(loadHosts().filter((x) => x.hostId !== h.hostId))
  return h
}
