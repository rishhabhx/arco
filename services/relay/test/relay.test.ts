/**
 * the relay on Bun with stand-in hosts and devices: a host takes its room only with its key, a device's stream is
 * joined by the host and carries bytes both ways untouched, and every way it can end closes both sides.
 */
import { afterAll, expect, test } from "bun:test"
import { exportPublic, newKeyPair, sign, thumbprint } from "../../../packages/core/src/remote/keys.ts"
import { startRelay } from "../src/bun.ts"
import { CLOSE, LIMITS, PING, PONG, registerText } from "../src/room.ts"

const relay = startRelay({ port: 0 })
afterAll(() => relay.stop())
const ws = (path: string) => relay.url.replace("http", "ws") + path

/** a WebSocket that keeps what it's sent, and how it closed. */
function open(path: string) {
  const s = new WebSocket(ws(path))
  s.binaryType = "arraybuffer"
  const got: (string | Uint8Array)[] = []
  let closed: { code: number; reason: string } | null = null
  let wake = () => {}
  s.onmessage = (e) => {
    got.push(typeof e.data === "string" ? e.data : new Uint8Array(e.data))
    wake()
  }
  s.onclose = (e) => {
    closed = { code: e.code, reason: e.reason }
    wake()
  }
  const until = async <T>(fn: () => T | null | undefined | false, ms = 3000): Promise<T> => {
    for (const end = Date.now() + ms; Date.now() < end; ) {
      const v = fn()
      if (v) return v
      await new Promise<void>((r) => {
        wake = r
        setTimeout(r, 50)
      })
    }
    throw new Error(`timed out on ${path}`)
  }
  return {
    s,
    got,
    closed: () => closed,
    ready: () => new Promise((r) => (s.readyState === 1 ? r(null) : (s.onopen = r))),
    next: () => until(() => got.shift()),
    json: async () => JSON.parse((await until(() => got.shift())) as string),
    ended: () => until(() => closed),
  }
}

async function host() {
  const key = await newKeyPair(false)
  const pub = await exportPublic(key.publicKey)
  const room = await thumbprint(pub)
  const control = open(`/host?room=${room}`)
  const challenge = await control.json()
  control.s.send(JSON.stringify({ t: "register", hostKey: pub, sig: await sign(key.privateKey, registerText(room, challenge.nonce)) }))
  expect(await control.json()).toEqual({ t: "registered", room })
  return { key, pub, room, control }
}

test("a device's stream is joined by its host and carries bytes both ways, as they were sent", async () => {
  const h = await host()
  const device = open(`/connect?room=${h.room}`)
  await device.ready()
  // sent before the host joins: it waits.
  device.s.send(new Uint8Array([1, 2, 3]))
  const { stream } = await h.control.json()
  const joined = open(`/stream?room=${h.room}&stream=${stream}`)
  expect(await joined.next()).toEqual(new Uint8Array([1, 2, 3]))
  joined.s.send(new Uint8Array([9, 8]))
  expect(await device.next()).toEqual(new Uint8Array([9, 8]))
  device.s.send("text too")
  expect(await joined.next()).toBe("text too")
  // the device leaves: the host's side of the stream closes.
  device.s.close()
  expect((await joined.ended()).code).toBe(CLOSE.peerGone)
  h.control.s.close()
})

test("a room is taken only with the key it's named for", async () => {
  const real = await newKeyPair(false)
  const room = await thumbprint(await exportPublic(real.publicKey))
  const thief = await newKeyPair(false)
  const control = open(`/host?room=${room}`)
  const { nonce } = await control.json()
  // the thief's own key, or a signature for another nonce, gets nothing.
  control.s.send(JSON.stringify({ t: "register", hostKey: await exportPublic(thief.publicKey), sig: await sign(thief.privateKey, registerText(room, nonce)) }))
  expect((await control.ended()).code).toBe(CLOSE.refused)
  const again = open(`/host?room=${room}`)
  await again.json()
  again.s.send(JSON.stringify({ t: "register", hostKey: await exportPublic(real.publicKey), sig: await sign(real.privateKey, registerText(room, "old")) }))
  expect((await again.ended()).code).toBe(CLOSE.refused)
  // with no host there, a device is told so.
  const device = open(`/connect?room=${room}`)
  expect((await device.ended()).code).toBe(CLOSE.hostOffline)
  expect(relay.rooms.has(room)).toBe(false)
})

test("a host connecting again replaces its old connection; a host gone ends its streams", async () => {
  const h = await host()
  const device = open(`/connect?room=${h.room}`)
  const { stream } = await h.control.json()
  open(`/stream?room=${h.room}&stream=${stream}`)
  // nobody else can join a stream, or join one twice.
  const twice = open(`/stream?room=${h.room}&stream=${stream}`)
  expect((await twice.ended()).code).toBe(CLOSE.refused)
  const control2 = open(`/host?room=${h.room}`)
  const { nonce } = await control2.json()
  control2.s.send(JSON.stringify({ t: "register", hostKey: h.pub, sig: await sign(h.key.privateKey, registerText(h.room, nonce)) }))
  expect((await h.control.ended()).code).toBe(CLOSE.replaced)
  // the old control connection ending doesn't take the room with it.
  await control2.json()
  expect(device.closed()).toBeNull()
  control2.s.close()
  expect((await device.ended()).code).toBe(CLOSE.hostOffline)
})

test("a host's ping is answered", async () => {
  const h = await host()
  h.control.s.send(PING)
  expect(await h.control.next()).toBe(PONG)
  h.control.s.close()
})

test("a stream the host doesn't join, or floods before it does, is closed", async () => {
  const was = { ...LIMITS }
  LIMITS.joinMs = 200
  LIMITS.pending = 1000
  try {
    const h = await host()
    const slow = open(`/connect?room=${h.room}`)
    await h.control.json()
    expect((await slow.ended()).code).toBe(CLOSE.timeout)
    const flood = open(`/connect?room=${h.room}`)
    await flood.ready()
    await h.control.json()
    flood.s.send(new Uint8Array(1500))
    expect((await flood.ended()).code).toBe(CLOSE.tooBig)
    h.control.s.close()
  } finally {
    Object.assign(LIMITS, was)
  }
})
