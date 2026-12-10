/**
 * end-to-end encryption between a device and its host, for routes where something in between carries the bytes (the
 * relay). the relay sees who talks to whom and how much, never what.
 *
 *  - each side makes a fresh P-256 key for the connection (forward secrecy) and they agree on a secret (ECDH).
 *  - the host signs the whole exchange with its identity key, which the device learned when it paired; the device
 *    signs it with the key it paired with. so neither side can be stood in for, and the device is signed in by the
 *    same act: no challenge follows.
 *  - each direction has its own AES-GCM key, and a counter for its nonce: a message dropped, repeated or reordered
 *    fails to open, and the connection ends.
 *
 * WebCrypto only: the browser and the daemon run the same code.
 */
import { b64url, fromB64url, isPublicJwk, type PublicJwk, sign, verify } from "./keys.ts"

export const E2E_VERSION = "arco-e2e/1"

export interface E2eHello {
  t: "e2e.hello"
  v: string
  hostId: string
  deviceId: string
  eph: string
  nonce: string
  /** a device pairing (deviceId PAIRING): the key it pairs with, which signs its side of this handshake. */
  pairKey?: PublicJwk
}
export interface E2eReply {
  t: "e2e.reply"
  eph: string
  nonce: string
  sig: string
  /** the host's identity key: a pairing device checks it against the thumbprint in its link. */
  hostKey?: PublicJwk
}

/** the deviceId of a device that isn't paired yet: its first sealed message is the pairing secret. */
export const PAIRING = "pairing"
export interface E2eAuth {
  t: "e2e.auth"
  sig: string
}

/** one direction's sealing and the other's opening, in order. */
export interface E2eChannel {
  seal(plain: Uint8Array): Promise<Uint8Array<ArrayBuffer>>
  open(sealed: Uint8Array): Promise<Uint8Array<ArrayBuffer>>
}

const ECDH = { name: "ECDH", namedCurve: "P-256" } as const
const enc = new TextEncoder()

async function ephemeral() {
  const pair = (await crypto.subtle.generateKey(ECDH, false, ["deriveBits"])) as CryptoKeyPair
  return { pair, pub: b64url(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))) }
}

const transcript = (hostId: string, deviceId: string, ephD: string, ephH: string, nD: string, nH: string) =>
  [E2E_VERSION, hostId, deviceId, ephD, ephH, nD, nH].join("\n")

async function channel(mine: CryptoKey, theirs: string, script: string, send: string, recv: string) {
  const their = await crypto.subtle.importKey("raw", fromB64url(theirs), ECDH, false, [])
  const secret = await crypto.subtle.deriveBits({ name: "ECDH", public: their } as EcdhKeyDeriveParams, mine, 256)
  const base = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveKey"])
  const salt = await crypto.subtle.digest("SHA-256", enc.encode(script))
  const key = (info: string) =>
    crypto.subtle.deriveKey(
      { name: "HKDF", hash: "SHA-256", salt, info: enc.encode(info) },
      base,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    )
  const [out, inn] = await Promise.all([key(send), key(recv)])
  let sent = 0n
  let got = 0n
  const iv = (n: bigint) => {
    const b = new Uint8Array(12)
    new DataView(b.buffer).setBigUint64(4, n)
    return b
  }
  return {
    async seal(plain: Uint8Array) {
      return new Uint8Array(
        await crypto.subtle.encrypt({ name: "AES-GCM", iv: iv(sent++) }, out, plain as BufferSource),
      )
    },
    async open(sealed: Uint8Array) {
      // a failure leaves the counter where it was; the caller ends the connection.
      const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: iv(got) }, inn, sealed as BufferSource)
      got++
      return new Uint8Array(plain)
    },
  } satisfies E2eChannel
}

const nonce = () => b64url(crypto.getRandomValues(new Uint8Array(16)))
const EPH = /^[A-Za-z0-9_-]{87}$/
const NONCE = /^[A-Za-z0-9_-]{22}$/

/** the device's side: what to send first, then how to finish once the host replies. */
export async function deviceHandshake(o: { hostId: string; deviceId: string; pairKey?: PublicJwk }) {
  const eph = await ephemeral()
  const hello: E2eHello = {
    t: "e2e.hello",
    v: E2E_VERSION,
    hostId: o.hostId,
    deviceId: o.pairKey ? PAIRING : o.deviceId,
    eph: eph.pub,
    nonce: nonce(),
    ...(o.pairKey ? { pairKey: o.pairKey } : {}),
  }
  return {
    hello,
    /** checks the host's signature against the key it paired with; throws if it isn't that host. */
    async finish(
      reply: E2eReply,
      hostKey: PublicJwk,
      deviceKey: CryptoKey,
    ): Promise<{ auth: E2eAuth; channel: E2eChannel }> {
      if (reply?.t !== "e2e.reply" || !EPH.test(reply.eph) || !NONCE.test(reply.nonce))
        throw new Error("the host's answer isn't an arco handshake")
      const script = transcript(o.hostId, hello.deviceId, hello.eph, reply.eph, hello.nonce, reply.nonce)
      if (!(await verify(hostKey, `host\n${script}`, reply.sig)))
        throw new Error("this isn't the host this device paired with: its key doesn't match")
      const auth: E2eAuth = { t: "e2e.auth", sig: await sign(deviceKey, `device\n${script}`) }
      return { auth, channel: await channel(eph.pair.privateKey, reply.eph, script, "d2h", "h2d") }
    },
  }
}

/** the host's side: its reply to a device's hello, then the device's proof, checked against its paired key. */
export async function hostHandshake(
  hello: E2eHello,
  o: { hostId: string; hostKey: CryptoKey; hostPublic?: PublicJwk },
) {
  if (hello?.t !== "e2e.hello" || hello.v !== E2E_VERSION) throw new Error(`not an ${E2E_VERSION} handshake`)
  if (hello.hostId !== o.hostId) throw new Error("that handshake is for another host")
  if (typeof hello.deviceId !== "string" || !EPH.test(hello.eph) || !NONCE.test(hello.nonce))
    throw new Error("a malformed handshake")
  const pairing = hello.deviceId === PAIRING
  if (pairing !== (hello.pairKey !== undefined) || (pairing && !isPublicJwk(hello.pairKey)))
    throw new Error("a malformed handshake")
  const eph = await ephemeral()
  const n = nonce()
  const script = transcript(o.hostId, hello.deviceId, hello.eph, eph.pub, hello.nonce, n)
  const reply: E2eReply = {
    t: "e2e.reply",
    eph: eph.pub,
    nonce: n,
    sig: await sign(o.hostKey, `host\n${script}`),
    ...(o.hostPublic ? { hostKey: o.hostPublic } : {}),
  }
  return {
    reply,
    deviceId: hello.deviceId,
    /** a device pairing: the key it signs with, which the secret it sends next pairs. */
    pairKey: pairing ? hello.pairKey! : null,
    /** null when the device's signature doesn't check out: it isn't who it says. */
    async finish(auth: E2eAuth, deviceKey: PublicJwk): Promise<E2eChannel | null> {
      if (auth?.t !== "e2e.auth" || typeof auth.sig !== "string") return null
      if (!(await verify(deviceKey, `device\n${script}`, auth.sig))) return null
      return channel(eph.pair.privateKey, hello.eph, script, "h2d", "d2h")
    },
  }
}
