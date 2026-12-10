/**
 * the devices paired with this host, the pairings not yet redeemed, and the host's own identity, kept in the store
 * (spec/store/004-devices.sql). a pairing's secret is never kept, only its hash; it works once, before it expires.
 */
import type { Database } from "bun:sqlite"
import { isPublicJwk, newKeyPair, type PublicJwk, randomId, sha256, thumbprint } from "./keys.ts"
import { parseScopes, type Scope } from "./scopes.ts"

export interface DeviceInfo {
  id: string
  label: string
  scopes: Scope[]
  thumbprint: string
  platform: string | null
  pairedVia: string
  createdAt: number
  lastSeenAt: number | null
  revokedAt: number | null
}

type DeviceRow = {
  id: string
  label: string
  scopes: string
  public_key: string
  thumbprint: string
  platform: string | null
  paired_via: string
  created_at: number
  last_seen_at: number | null
  revoked_at: number | null
}

export const PAIRING_TTL_MS = 5 * 60_000
const LABEL_MAX = 60

const rowToDevice = (r: DeviceRow): DeviceInfo => ({
  id: r.id,
  label: r.label,
  scopes: parseScopes(JSON.parse(r.scopes)) ?? [],
  thumbprint: r.thumbprint,
  platform: r.platform,
  pairedVia: r.paired_via,
  createdAt: r.created_at,
  lastSeenAt: r.last_seen_at,
  revokedAt: r.revoked_at,
})

export const cleanLabel = (v: unknown, fallback: string) =>
  (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, "").trim() : "").slice(0, LABEL_MAX) || fallback

export class Devices {
  constructor(private db: Database) {}

  /** this host's id: made once, kept for good, the same over every route a device reaches it by. */
  hostId(): string {
    const row = this.db.query("SELECT value FROM host WHERE key = 'id'").get() as { value: string } | null
    if (row) return row.value
    const id = `h_${randomId(12)}`
    this.db.query("INSERT OR IGNORE INTO host (key, value) VALUES ('id', ?)").run(id)
    return (this.db.query("SELECT value FROM host WHERE key = 'id'").get() as { value: string }).value
  }

  /**
   * this host's identity key: made once, kept in the store. devices learn its public half when they pair (or sign in
   * over a direct route), and a route through something in between (the relay) is end to end with it (e2e.ts).
   */
  async identity(): Promise<{ privateKey: CryptoKey; publicJwk: PublicJwk }> {
    let row = this.db.query("SELECT value FROM host WHERE key = 'key'").get() as { value: string } | null
    if (!row) {
      const pair = await newKeyPair(true)
      const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey)
      this.db.query("INSERT OR IGNORE INTO host (key, value) VALUES ('key', ?)").run(JSON.stringify(jwk))
      row = this.db.query("SELECT value FROM host WHERE key = 'key'").get() as { value: string }
    }
    const jwk = JSON.parse(row.value) as JsonWebKey
    const publicJwk: PublicJwk = { kty: "EC", crv: "P-256", x: jwk.x!, y: jwk.y! }
    this.db.query("INSERT OR IGNORE INTO host (key, value) VALUES ('key.public', ?)").run(JSON.stringify(publicJwk))
    const privateKey = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, [
      "sign",
    ])
    return { privateKey, publicJwk }
  }

  /** the identity key's public half, once identity() has made it; null before. */
  publicKey(): PublicJwk | null {
    const row = this.db.query("SELECT value FROM host WHERE key = 'key.public'").get() as { value: string } | null
    return row ? JSON.parse(row.value) : null
  }

  list(): DeviceInfo[] {
    return (this.db.query("SELECT * FROM devices ORDER BY created_at").all() as DeviceRow[]).map(rowToDevice)
  }

  /** a device that may connect: paired and not revoked. */
  active(id: string): (DeviceInfo & { publicKey: PublicJwk }) | null {
    const r = this.db.query("SELECT * FROM devices WHERE id = ? AND revoked_at IS NULL").get(id) as DeviceRow | null
    return r ? { ...rowToDevice(r), publicKey: JSON.parse(r.public_key) } : null
  }

  get(id: string): DeviceInfo | null {
    const r = this.db.query("SELECT * FROM devices WHERE id = ?").get(id) as DeviceRow | null
    return r ? rowToDevice(r) : null
  }

  seen(id: string) {
    this.db.query("UPDATE devices SET last_seen_at = ? WHERE id = ?").run(Date.now(), id)
  }

  revoke(id: string): boolean {
    return (
      this.db.query("UPDATE devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").run(Date.now(), id)
        .changes > 0
    )
  }

  rename(id: string, label: string): boolean {
    return this.db.query("UPDATE devices SET label = ? WHERE id = ?").run(cleanLabel(label, "device"), id).changes > 0
  }

  /** a one-time pairing: the secret goes to the caller, only its hash is kept. */
  async createPairing(scopes: Scope[], label: string | null, ttlMs = PAIRING_TTL_MS) {
    const secret = randomId(32)
    const now = Date.now()
    this.db.query("DELETE FROM pairings WHERE expires_at < ? OR used_at IS NOT NULL").run(now)
    this.db
      .query("INSERT INTO pairings (hash, scopes, label, created_at, expires_at) VALUES (?, ?, ?, ?, ?)")
      .run(await sha256(secret), JSON.stringify(scopes), label, now, now + ttlMs)
    return { secret, expiresAt: now + ttlMs }
  }

  /**
   * redeem a pairing: the device's key becomes a device with the pairing's scopes. null when the secret is
   * unknown, used or expired, or the key isn't a P-256 public key.
   */
  async redeem(
    secret: unknown,
    publicKey: unknown,
    opts: { label?: unknown; platform?: unknown; via: string },
  ): Promise<DeviceInfo | null | "key_in_use"> {
    if (typeof secret !== "string" || secret.length > 100 || !isPublicJwk(publicKey)) return null
    const hash = await sha256(secret)
    const thumb = await thumbprint(publicKey)
    const now = Date.now()
    const out = this.db.transaction(() => {
      const p = this.db
        .query("SELECT * FROM pairings WHERE hash = ? AND used_at IS NULL AND expires_at >= ?")
        .get(hash, now) as { scopes: string; label: string | null } | null
      if (!p) return null
      const existing = this.db.query("SELECT id FROM devices WHERE thumbprint = ? AND revoked_at IS NULL").get(thumb)
      if (existing) return "key_in_use" as const
      this.db.query("UPDATE pairings SET used_at = ? WHERE hash = ?").run(now, hash)
      const id = `d_${randomId(9)}`
      // the label given at pairing (on the host) wins over what the device calls itself.
      const label = p.label ?? cleanLabel(opts.label, "device")
      this.db
        .query(
          "INSERT INTO devices (id, label, scopes, public_key, thumbprint, platform, paired_via, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          id,
          label,
          p.scopes,
          JSON.stringify({ kty: "EC", crv: "P-256", x: publicKey.x, y: publicKey.y }),
          thumb,
          typeof opts.platform === "string" ? opts.platform.slice(0, 40) : null,
          opts.via,
          now,
        )
      return id
    })()
    if (out === null || out === "key_in_use") return out
    return this.get(out)
  }
}
