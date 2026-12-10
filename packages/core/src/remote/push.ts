/**
 * web push: a paired browser gives its push service's endpoint and keys, and the daemon sends it its notices.
 *
 *  - the payload is encrypted for that browser alone (RFC 8291, aes128gcm): the push service only carries it.
 *  - the daemon signs each request with its own VAPID key (RFC 8292), made once and kept in the store, so a push
 *    service takes requests for a subscription only from the host that made it.
 *  - subscriptions belong to a device: a revoked device gets nothing, and one the push service says is gone (404,
 *    410) is dropped.
 */
import type { Database } from "bun:sqlite"

export interface PushSubscription {
  endpoint: string
  /** the browser's P-256 public key, uncompressed, base64url. */
  p256dh: string
  /** its 16-byte auth secret, base64url. */
  auth: string
}

export interface PushMessage {
  title: string
  body: string
  /** where a click on it opens, in the web app. */
  url: string | null
  /** a newer push with the same tag replaces it. */
  tag: string | null
}

/** whose the requests are, as push services ask: the package's own page, never the user's address. */
const SUBJECT = "https://www.npmjs.com/package/arcocode"

type Bytes = Uint8Array<ArrayBuffer>

const enc = new TextEncoder()

export const b64url = (b: Uint8Array) => Buffer.from(b).toString("base64url")
export const fromB64url = (s: string): Bytes => new Uint8Array(Buffer.from(s, "base64url"))

function concat(...parts: Bytes[]): Bytes {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}

async function hmac(key: Bytes, data: Bytes): Promise<Bytes> {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, data))
}

/** HKDF with one block of output, which is all web push needs (32 bytes at most). */
async function hkdf(salt: Bytes, ikm: Bytes, info: Bytes, length: number): Promise<Bytes> {
  const prk = await hmac(salt, ikm)
  return (await hmac(prk, concat(info, new Uint8Array([1])))).slice(0, length)
}

/** a subscription's endpoint the daemon will post to: https, or plain http on this machine (tests, a local relay). */
export function validEndpoint(endpoint: string): boolean {
  try {
    const u = new URL(endpoint)
    if (u.protocol === "https:") return true
    return u.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname)
  } catch {
    return false
  }
}

/**
 * the payload encrypted for one browser (RFC 8291): a fresh key pair and salt each time, so the same text never
 * looks the same twice. `as` and `salt` are only given by tests.
 */
export async function encryptPayload(
  sub: Pick<PushSubscription, "p256dh" | "auth">,
  payload: Bytes,
  fixed?: { as: CryptoKeyPair; salt: Bytes },
): Promise<Bytes> {
  const uaPublic = fromB64url(sub.p256dh)
  const authSecret = fromB64url(sub.auth)
  const as =
    fixed?.as ??
    ((await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair)
  const asPublic = new Uint8Array(await crypto.subtle.exportKey("raw", as.publicKey))
  const uaKey = await crypto.subtle.importKey("raw", uaPublic, { name: "ECDH", namedCurve: "P-256" }, false, [])
  const shared = new Uint8Array(
    await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey } as EcdhKeyDeriveParams, as.privateKey, 256),
  )
  const ikm = await hkdf(authSecret, shared, concat(enc.encode("WebPush: info\0"), uaPublic, asPublic), 32)
  const salt = fixed?.salt ?? crypto.getRandomValues(new Uint8Array(16))
  const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16)
  const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12)
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"])
  // one record: the payload, then the last-record delimiter.
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, concat(payload, new Uint8Array([2]))),
  )
  const header = new Uint8Array(21)
  header.set(salt, 0)
  new DataView(header.buffer).setUint32(16, 4096)
  header[20] = asPublic.length
  return concat(header, asPublic, sealed)
}

export interface Vapid {
  /** the public key, uncompressed, base64url: what a browser subscribes with. */
  publicKey: string
  privateKey: CryptoKey
}

/** this host's VAPID key: made once, kept in the store's host table. */
export async function vapidKey(db: Database): Promise<Vapid> {
  const row = db.query("SELECT value FROM host WHERE key = 'vapid'").get() as { value: string } | null
  let jwk: JsonWebKey
  if (row) jwk = JSON.parse(row.value)
  else {
    const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair
    jwk = await crypto.subtle.exportKey("jwk", pair.privateKey)
    db.query("INSERT OR IGNORE INTO host (key, value) VALUES ('vapid', ?)").run(JSON.stringify(jwk))
    // two daemons racing: whichever was kept wins.
    jwk = JSON.parse((db.query("SELECT value FROM host WHERE key = 'vapid'").get() as { value: string }).value)
  }
  const privateKey = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"])
  const publicKey = b64url(concat(new Uint8Array([4]), fromB64url(jwk.x!), fromB64url(jwk.y!)))
  return { publicKey, privateKey }
}

/** the Authorization header for one endpoint (RFC 8292): a JWT for the push service's origin, good for 12 hours. */
export async function vapidAuth(vapid: Vapid, endpoint: string, now = Date.now()): Promise<string> {
  const head = b64url(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })))
  const claims = b64url(
    enc.encode(
      JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: SUBJECT }),
    ),
  )
  const signed = `${head}.${claims}`
  const sig = new Uint8Array(
    await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, vapid.privateKey, enc.encode(signed)),
  )
  return `vapid t=${signed}.${b64url(sig)}, k=${vapid.publicKey}`
}

export class PushSubscriptions {
  constructor(private db: Database) {}

  add(deviceId: string, sub: PushSubscription) {
    this.db
      .query(
        `INSERT INTO push_subscriptions (endpoint, device_id, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (endpoint) DO UPDATE SET device_id = excluded.device_id, p256dh = excluded.p256dh, auth = excluded.auth`,
      )
      .run(sub.endpoint, deviceId, sub.p256dh, sub.auth, Date.now())
  }

  remove(endpoint: string, deviceId?: string): boolean {
    return deviceId
      ? this.db.query("DELETE FROM push_subscriptions WHERE endpoint = ? AND device_id = ?").run(endpoint, deviceId)
          .changes > 0
      : this.db.query("DELETE FROM push_subscriptions WHERE endpoint = ?").run(endpoint).changes > 0
  }

  /** a device's, or every device's that may still connect. */
  list(deviceId?: string): (PushSubscription & { deviceId: string })[] {
    const rows = this.db
      .query(
        `SELECT p.endpoint, p.device_id, p.p256dh, p.auth FROM push_subscriptions p
         JOIN devices d ON d.id = p.device_id AND d.revoked_at IS NULL
         ${deviceId ? "WHERE p.device_id = ?" : ""} ORDER BY p.created_at`,
      )
      .all(...(deviceId ? [deviceId] : [])) as { endpoint: string; device_id: string; p256dh: string; auth: string }[]
    return rows.map((r) => ({ endpoint: r.endpoint, deviceId: r.device_id, p256dh: r.p256dh, auth: r.auth }))
  }
}

/** sends one message to one subscription; says "sent", "gone" (drop it) or what went wrong. */
export async function sendPush(
  vapid: Vapid,
  sub: PushSubscription,
  msg: PushMessage,
  opts: { urgent?: boolean; ttlSeconds?: number } = {},
): Promise<"sent" | "gone" | string> {
  try {
    const body = await encryptPayload(sub, enc.encode(JSON.stringify(msg)))
    const r = await fetch(sub.endpoint, {
      method: "POST",
      headers: {
        authorization: await vapidAuth(vapid, sub.endpoint),
        "content-encoding": "aes128gcm",
        "content-type": "application/octet-stream",
        ttl: String(opts.ttlSeconds ?? 24 * 3600),
        urgency: opts.urgent ? "high" : "normal",
        ...(msg.tag ? { topic: msg.tag.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32) || "arco" } : {}),
      },
      body,
      signal: AbortSignal.timeout(8000),
    })
    if (r.status === 404 || r.status === 410) return "gone"
    return r.ok ? "sent" : `${r.status} ${r.statusText}`
  } catch (e) {
    return (e as Error).message
  }
}
