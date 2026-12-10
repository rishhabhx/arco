import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { MIGRATIONS } from "../src/platform/store.ts"
import { encryptPayload, PushSubscriptions, sendPush, validEndpoint, vapidAuth, vapidKey } from "../src/remote/push.ts"
import { newReceiver, verifyVapid } from "./support/push-receiver.ts"

function db() {
  const d = new Database(":memory:")
  for (const m of MIGRATIONS) d.exec(m)
  return d
}

test("a push payload opens only with the browser's own keys, and differs every time", async () => {
  const ua = await newReceiver()
  const text = new TextEncoder().encode(JSON.stringify({ title: "arco", body: "needs you" }))
  const a = await encryptPayload(ua, text)
  const b = await encryptPayload(ua, text)
  expect(await ua.open(a)).toBe('{"title":"arco","body":"needs you"}')
  expect(Buffer.from(a).equals(Buffer.from(b))).toBe(false)
  // the record size is the default, 4096, and the sender's key is an uncompressed P-256 point.
  expect(new DataView(a.buffer).getUint32(16)).toBe(4096)
  expect(a[20]).toBe(65)
  await expect((await newReceiver()).open(a)).rejects.toThrow()
})

test("the host's VAPID key is made once and signs for the push service's origin", async () => {
  const store = db()
  const k1 = await vapidKey(store)
  const k2 = await vapidKey(store)
  expect(k2.publicKey).toBe(k1.publicKey)
  const now = Date.now()
  const { claims, key } = await verifyVapid(await vapidAuth(k1, "https://push.example.com/send/abc", now))
  expect(key).toBe(k1.publicKey)
  expect(claims.aud).toBe("https://push.example.com")
  expect(claims.exp).toBe(Math.floor(now / 1000) + 12 * 3600)
  expect(claims.sub).toMatch(/^https:\/\//)
})

test("only https endpoints are posted to, or plain http on this machine", () => {
  expect(validEndpoint("https://fcm.googleapis.com/fcm/send/x")).toBe(true)
  expect(validEndpoint("http://127.0.0.1:9/x")).toBe(true)
  expect(validEndpoint("http://10.0.0.2/x")).toBe(false)
  expect(validEndpoint("file:///etc/passwd")).toBe(false)
  expect(validEndpoint("not a url")).toBe(false)
})

test("a revoked device's subscriptions get nothing; a gone one is reported so it can be dropped", async () => {
  const store = db()
  const subs = new PushSubscriptions(store)
  for (const id of ["d1", "d2"])
    store
      .query(
        "INSERT INTO devices (id, label, scopes, public_key, thumbprint, paired_via, created_at) VALUES (?, ?, '[]', '{}', ?, 'link', 0)",
      )
      .run(id, id, `t-${id}`)
  subs.add("d1", { endpoint: "https://a.example/1", p256dh: "x", auth: "y" })
  subs.add("d2", { endpoint: "https://a.example/2", p256dh: "x", auth: "y" })
  expect(subs.list().map((s) => s.deviceId)).toEqual(["d1", "d2"])
  store.query("UPDATE devices SET revoked_at = 1 WHERE id = 'd2'").run()
  expect(subs.list().map((s) => s.deviceId)).toEqual(["d1"])
  // another device can't take one off that isn't its own.
  expect(subs.remove("https://a.example/1", "d2")).toBe(false)
  expect(subs.remove("https://a.example/1", "d1")).toBe(true)

  const ua = await newReceiver()
  let status = 410
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(null, { status }) })
  try {
    const sub = { endpoint: `http://127.0.0.1:${server.port}/push`, ...ua }
    const msg = { title: "t", body: "b", url: null, tag: null }
    expect(await sendPush(await vapidKey(store), sub, msg)).toBe("gone")
    status = 201
    expect(await sendPush(await vapidKey(store), sub, msg)).toBe("sent")
  } finally {
    server.stop(true)
  }
})
