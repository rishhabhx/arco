import { expect, test } from "bun:test"
import { deviceHandshake, hostHandshake, PAIRING } from "../src/remote/e2e.ts"
import { exportPublic, newKeyPair } from "../src/remote/keys.ts"

const text = (b: Uint8Array) => new TextDecoder().decode(b)
const bytes = (s: string) => new TextEncoder().encode(s)

async function parties() {
  const host = await newKeyPair(false)
  const device = await newKeyPair(false)
  return { host, device, hostPub: await exportPublic(host.publicKey), devicePub: await exportPublic(device.publicKey) }
}

test("a device and its host agree on keys only each of them holds, and talk both ways in order", async () => {
  const p = await parties()
  const d = await deviceHandshake({ hostId: "h_1", deviceId: "d_1" })
  const h = await hostHandshake(d.hello, { hostId: "h_1", hostKey: p.host.privateKey })
  expect(h.deviceId).toBe("d_1")
  const { auth, channel: dc } = await d.finish(h.reply, p.hostPub, p.device.privateKey)
  const hc = (await h.finish(auth, p.devicePub))!
  expect(hc).not.toBeNull()

  const a = await dc.seal(bytes("one"))
  const b = await dc.seal(bytes("two"))
  expect(text(await hc.open(a))).toBe("one")
  expect(text(await hc.open(b))).toBe("two")
  expect(text(await dc.open(await hc.seal(bytes("back"))))).toBe("back")
  // the same text sealed twice never looks the same.
  expect(Buffer.from(await dc.seal(bytes("x"))).equals(Buffer.from(await dc.seal(bytes("x"))))).toBe(false)
})

test("whatever carries the bytes can't stand in for the host, read, replay, reorder or change them", async () => {
  const p = await parties()
  const relay = await newKeyPair(false)
  const d = await deviceHandshake({ hostId: "h_1", deviceId: "d_1" })
  // a relay answering with its own key is caught by the device.
  const fake = await hostHandshake(d.hello, { hostId: "h_1", hostKey: relay.privateKey })
  await expect(d.finish(fake.reply, p.hostPub, p.device.privateKey)).rejects.toThrow(/isn't the host/)

  const h = await hostHandshake(d.hello, { hostId: "h_1", hostKey: p.host.privateKey })
  const { auth, channel: dc } = await d.finish(h.reply, p.hostPub, p.device.privateKey)
  // a device key the host doesn't know for that device isn't let in.
  expect(await h.finish(auth, await exportPublic(relay.publicKey))).toBeNull()
  const hc = (await h.finish(auth, p.devicePub))!

  const first = await dc.seal(bytes("first"))
  const second = await dc.seal(bytes("second"))
  await expect(hc.open(second)).rejects.toThrow()
  expect(text(await hc.open(first))).toBe("first")
  await expect(hc.open(first)).rejects.toThrow()
  const changed = new Uint8Array(second)
  changed[0]! ^= 1
  await expect(hc.open(changed)).rejects.toThrow()
  expect(text(await hc.open(second))).toBe("second")
})

test("a hello for another host, or not a handshake at all, is refused", async () => {
  const p = await parties()
  const d = await deviceHandshake({ hostId: "h_other", deviceId: "d_1" })
  await expect(hostHandshake(d.hello, { hostId: "h_1", hostKey: p.host.privateKey })).rejects.toThrow(/another host/)
  await expect(hostHandshake({ t: "nope" } as any, { hostId: "h_1", hostKey: p.host.privateKey })).rejects.toThrow()
  await expect(
    hostHandshake({ ...d.hello, hostId: "h_1", eph: "short" }, { hostId: "h_1", hostKey: p.host.privateKey }),
  ).rejects.toThrow(/malformed/)
})

test("a device pairing signs with the key it pairs, and learns the host's key from the reply", async () => {
  const p = await parties()
  const d = await deviceHandshake({ hostId: "h_1", deviceId: "", pairKey: p.devicePub })
  expect(d.hello.deviceId).toBe(PAIRING)
  const h = await hostHandshake(d.hello, { hostId: "h_1", hostKey: p.host.privateKey, hostPublic: p.hostPub })
  expect(h.pairKey).toEqual(p.devicePub)
  expect(h.reply.hostKey).toEqual(p.hostPub)
  const { auth, channel } = await d.finish(h.reply, h.reply.hostKey!, p.device.privateKey)
  // signed by another key than the one it says it pairs: refused.
  const other = await newKeyPair(false)
  expect(await h.finish(auth, await exportPublic(other.publicKey))).toBeNull()
  const hc = (await h.finish(auth, h.pairKey!))!
  expect(text(await hc.open(await channel.seal(bytes("secret"))))).toBe("secret")
  // a pairing hello without its key, or a paired one with a key, isn't a handshake.
  const { pairKey: _, ...bare } = d.hello
  await expect(hostHandshake(bare, { hostId: "h_1", hostKey: p.host.privateKey })).rejects.toThrow(/malformed/)
})
