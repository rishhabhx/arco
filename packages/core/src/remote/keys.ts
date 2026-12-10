/**
 * the keys remote access runs on: a device holds a P-256 key pair and proves itself by signing the host's
 * challenge; nothing reusable (a token, a password) is ever sent. WebCrypto only, so the same code runs in
 * Bun and in a browser.
 */

export type PublicJwk = { kty: "EC"; crv: "P-256"; x: string; y: string }

const ALG = { name: "ECDSA", namedCurve: "P-256" } as const
const SIGN = { name: "ECDSA", hash: "SHA-256" } as const

export function b64url(bytes: Uint8Array): string {
  let s = ""
  for (const b of bytes) s += String.fromCharCode(b)
  return btoa(s).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")
}

export function fromB64url(text: string): Uint8Array<ArrayBuffer> {
  const s = atob(text.replaceAll("-", "+").replaceAll("_", "/") + "===".slice((text.length + 3) % 4))
  return Uint8Array.from(s, (c) => c.charCodeAt(0))
}

export function randomId(bytes = 16): string {
  return b64url(crypto.getRandomValues(new Uint8Array(bytes)))
}

export async function sha256(text: string): Promise<string> {
  return b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))))
}

/** a key pair whose private half can be exported (the CLI keeps it in a file) or not (a browser keeps it in IndexedDB). */
export async function newKeyPair(extractable: boolean): Promise<CryptoKeyPair> {
  return (await crypto.subtle.generateKey(ALG, extractable, ["sign", "verify"])) as CryptoKeyPair
}

export async function exportPublic(key: CryptoKey): Promise<PublicJwk> {
  const j = await crypto.subtle.exportKey("jwk", key)
  return { kty: "EC", crv: "P-256", x: j.x!, y: j.y! }
}

export function isPublicJwk(v: unknown): v is PublicJwk {
  const j = v as PublicJwk
  return (
    !!j &&
    j.kty === "EC" &&
    j.crv === "P-256" &&
    typeof j.x === "string" &&
    typeof j.y === "string" &&
    j.x.length === 43 &&
    j.y.length === 43
  )
}

/** RFC 7638: the key's identity, the same wherever it's computed. */
export function thumbprint(jwk: PublicJwk): Promise<string> {
  return sha256(`{"crv":"P-256","kty":"EC","x":"${jwk.x}","y":"${jwk.y}"}`)
}

/** what a device signs to connect: bound to this host, this connection's nonce and the device. */
export function challengeText(hostId: string, nonce: string, deviceId: string): string {
  return `arco-auth/1\n${hostId}\n${nonce}\n${deviceId}`
}

export async function sign(key: CryptoKey, text: string): Promise<string> {
  return b64url(new Uint8Array(await crypto.subtle.sign(SIGN, key, new TextEncoder().encode(text))))
}

export async function verify(jwk: PublicJwk, text: string, signature: string): Promise<boolean> {
  try {
    const key = await crypto.subtle.importKey("jwk", { ...jwk, ext: true }, ALG, false, ["verify"])
    return await crypto.subtle.verify(SIGN, key, fromB64url(signature), new TextEncoder().encode(text))
  } catch {
    return false
  }
}
