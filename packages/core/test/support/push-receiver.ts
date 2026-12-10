/** a browser's side of web push, for tests: its keys, and reading what a push service would hand it. */
import { b64url, fromB64url } from "../../src/remote/push.ts"

const enc = new TextEncoder()

async function hmac(key: Uint8Array<ArrayBuffer>, data: Uint8Array<ArrayBuffer>) {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, data))
}
const cat = (...p: Uint8Array[]) => {
  const out = new Uint8Array(p.reduce((n, x) => n + x.length, 0))
  let at = 0
  for (const x of p) {
    out.set(x, at)
    at += x.length
  }
  return out
}
const hkdf = async (salt: Uint8Array<ArrayBuffer>, ikm: Uint8Array<ArrayBuffer>, info: Uint8Array, n: number) =>
  (await hmac(await hmac(salt, ikm), cat(info, new Uint8Array([1])))).slice(0, n)

export async function newReceiver() {
  const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
    "deriveBits",
  ])) as CryptoKeyPair
  const pub = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))
  const auth = crypto.getRandomValues(new Uint8Array(16))
  return {
    p256dh: b64url(pub),
    auth: b64url(auth),
    /** the plaintext of an aes128gcm body sent to these keys. */
    async open(body: Uint8Array): Promise<string> {
      const salt = body.slice(0, 16)
      const idlen = body[20]!
      const asPublic = body.slice(21, 21 + idlen)
      const sealed = body.slice(21 + idlen)
      const asKey = await crypto.subtle.importKey("raw", asPublic, { name: "ECDH", namedCurve: "P-256" }, false, [])
      const shared = new Uint8Array(
        await crypto.subtle.deriveBits({ name: "ECDH", public: asKey } as EcdhKeyDeriveParams, pair.privateKey, 256),
      )
      const ikm = await hkdf(auth, shared, cat(enc.encode("WebPush: info\0"), pub, asPublic), 32)
      const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16)
      const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12)
      const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["decrypt"])
      const plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce }, key, sealed))
      // the last record ends in its delimiter, 2.
      if (plain[plain.length - 1] !== 2) throw new Error("no last-record delimiter")
      return new TextDecoder().decode(plain.slice(0, -1))
    },
  }
}

/** checks a VAPID Authorization header against the key it names; returns its claims. */
export async function verifyVapid(header: string): Promise<{ claims: any; key: string }> {
  const m = header.match(/^vapid t=([^,]+), k=(\S+)$/)
  if (!m) throw new Error(`not a vapid header: ${header}`)
  const [h, c, s] = m[1]!.split(".")
  const key = await crypto.subtle.importKey("raw", fromB64url(m[2]!), { name: "ECDSA", namedCurve: "P-256" }, false, [
    "verify",
  ])
  const ok = await crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    fromB64url(s!),
    enc.encode(`${h}.${c}`),
  )
  if (!ok) throw new Error("bad vapid signature")
  return { claims: JSON.parse(Buffer.from(c!, "base64url").toString()), key: m[2]! }
}
