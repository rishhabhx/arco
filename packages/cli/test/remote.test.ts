/**
 * remote access end to end: a host's daemon listens for devices (arco serve), pairs one with a one-time link
 * (arco pair), and another arco home pairs with it and runs commands there (arco hosts add, arco --host). a
 * device signs in by signing the host's challenge with its key; nothing before that is answered, a used or
 * expired link pairs nothing, scopes limit what a device may do, and a revoked device is cut off at once.
 */
import { afterAll, beforeAll, expect, test } from "bun:test"
import path from "node:path"
import os from "node:os"
import { existsSync, mkdtempSync, readFileSync, realpathSync } from "node:fs"
import { removeWhenFree } from "../../core/test/support/cleanup.ts"
import { cli, isolatedEnv } from "./harness.ts"
import { encodeJson, FrameDecoder } from "../../core/src/protocol.ts"
import { challengeText, exportPublic, isPublicJwk, newKeyPair, sign } from "../../core/src/remote/keys.ts"
import { METHOD_SCOPES } from "../../core/src/remote/scopes.ts"
import { cleanInheritedEnv } from "../../core/src/platform/paths.ts"
import { newReceiver, verifyVapid } from "../../core/test/support/push-receiver.ts"

const tmp = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "arco-remote-")))
// notices are written to a file, never shown on this desktop.
const hostEnv = isolatedEnv(path.join(tmp, "host"), "remote-host", {
  extra: { ARCO_REMOTE_PORT: "0", ARCO_NOTIFY_LOG: path.join(tmp, "notices.jsonl") },
})
// the other machine: its own home and socket, no daemon of its own.
const laptopEnv = isolatedEnv(path.join(tmp, "laptop"), "remote-laptop")
const host = cli(hostEnv, () => tmp)
const laptop = cli(laptopEnv, () => tmp)

let base = ""
let hostId = ""

/** a raw connection to the listener: frames over a WebSocket, the challenge first. */
async function rawSocket() {
  const ws = new WebSocket(`${base.replace("http", "ws")}/ws`)
  ws.binaryType = "arraybuffer"
  const dec = new FrameDecoder()
  const msgs: any[] = []
  let wake: (() => void) | null = null
  let closed = false
  ws.onmessage = (e) => {
    for (const f of dec.push(new Uint8Array(e.data as ArrayBuffer))) if (f.type === 1) msgs.push(f.msg)
    wake?.()
  }
  ws.onclose = () => {
    closed = true
    wake?.()
  }
  await new Promise((r) => (ws.onopen = r))
  const next = async (pred: (m: any) => boolean) => {
    for (const end = Date.now() + 5000; Date.now() < end; ) {
      const i = msgs.findIndex(pred)
      if (i >= 0) return msgs.splice(i, 1)[0]
      if (closed) return null
      await new Promise<void>((r) => {
        wake = r
        setTimeout(r, 100)
      })
    }
    return null
  }
  let id = 0
  const request = async (method: string, params: unknown = {}) => {
    const rid = ++id
    ws.send(encodeJson({ t: "req", id: rid, method, params }))
    return next((m) => m.t === "res" && m.id === rid)
  }
  const challenge = await next((m) => m.t === "evt" && m.event === "auth.challenge")
  return { ws, challenge: challenge?.data, request, isClosed: () => closed }
}

beforeAll(async () => {
  expect(await host.arco("devices")).toEqual([])
})

afterAll(async () => {
  await host.run("daemon", "stop")
  await Bun.sleep(400)
  await removeWhenFree(tmp)
})

test("every request names what a remote device needs to make it", () => {
  const listed = JSON.parse(readFileSync(path.resolve(import.meta.dir, "../../../spec/methods.json"), "utf8"))
    .methods as Record<string, string[]>
  const methods = Object.values(listed).flat().sort()
  expect(Object.keys(METHOD_SCOPES).sort()).toEqual(methods)
})

test("a device pairs with a one-time link and runs commands on the host", async () => {
  const off = await host.arco("serve")
  expect(off.listening).toBe(false)

  const p = await host.arco("pair", "--label", "laptop")
  expect(p.scopes).toEqual(["read", "operate"])
  expect(p.urls[0]).toContain(`#pair=${p.secret}&host=${p.hostId}`)
  base = p.urls[0].split("/#")[0]
  hostId = p.hostId
  const on = await host.arco("serve")
  expect(on.listening).toBe(true)

  // who's there, before any secret goes.
  const health = await (await fetch(`${base}/health`)).json()
  expect(health).toMatchObject({ app: "arco", hostId })
  // the host's identity key, which a relay route is checked against: public, and the same on every answer.
  expect(isPublicJwk(health.hostKey)).toBe(true)

  const added = await laptop.arco("hosts", "add", p.urls[0], "--name", "desk")
  expect(added).toMatchObject({ name: "desk", hostId, scopes: ["read", "operate"], hostKey: health.hostKey })
  // the laptop's key stays on the laptop; only its public half went.
  expect(existsSync(path.join(laptopEnv.ARCO_HOME, "device-key.json"))).toBe(true)

  // a link works once.
  const again = await laptop.run("hosts", "add", p.urls[0], "--name", "desk2")
  expect(again.code).toBe(1)
  expect(again.err.reason).toBe("pairing_invalid")

  // commands go to the host's daemon.
  const ls = await laptop.arco("--host", "desk", "ls")
  expect(ls.sessions).toEqual([])

  const devices = await host.arco("devices")
  expect(devices).toHaveLength(1)
  expect(devices[0]).toMatchObject({ label: "laptop", scopes: ["read", "operate"], pairedVia: "pairing" })
  expect(devices[0].lastSeenAt).toBeGreaterThan(0)
})

test("scopes limit a device: operate can't administer the host", async () => {
  const r = await laptop.run("--host", "desk", "devices")
  expect(r.code).toBe(1)
  expect(r.err.reason).toBe("forbidden")
  const pair = await laptop.run("--host", "desk", "pair")
  expect(pair.err.reason).toBe("forbidden")
})

test("--host can't send this machine's own commands elsewhere", async () => {
  const r = await laptop.run("--host", "desk", "daemon", "stop")
  expect(r.code).toBe(2)
  const unknown = await laptop.run("--host", "nowhere", "ls")
  expect(unknown.err.reason).toBe("host_unknown")
})

test("nothing is answered before a device signs in, and a wrong signature closes the connection", async () => {
  const s = await rawSocket()
  expect(s.challenge.hostId).toBe(hostId)
  const early = await s.request("session.list")
  expect(early.error.reason).toBe("unauthorized")
  // a key the host never paired.
  const stranger = await newKeyPair(false)
  for (let i = 0; i < 3; i++) {
    const r = await s.request("auth", {
      deviceId: "d_nobody",
      signature: await sign(stranger.privateKey, challengeText(hostId, s.challenge.nonce, "d_nobody")),
    })
    expect(r?.error?.reason ?? "closed").toMatch(/unauthorized|closed/)
  }
  for (let i = 0; i < 30 && !s.isClosed(); i++) await Bun.sleep(50)
  expect(s.isClosed()).toBe(true)
})

test("a pairing secret that's wrong pairs nothing; a device's app on another host's address may ask", async () => {
  const key = await newKeyPair(false)
  const res = await fetch(`${base}/pair`, {
    method: "POST",
    body: JSON.stringify({ secret: "x".repeat(43), publicKey: await exportPublic(key.publicKey) }),
  })
  expect(res.status).toBe(401)
  // one device's app talks to all its hosts: /health and /pair answer any page (nothing rides on cookies).
  const pre = await fetch(`${base}/pair`, { method: "OPTIONS", headers: { origin: "https://other.example" } })
  expect(pre.status).toBe(204)
  expect(pre.headers.get("access-control-allow-origin")).toBe("*")
  expect((await fetch(`${base}/health`)).headers.get("access-control-allow-origin")).toBe("*")
})

/** pair a raw device (a key of its own) with the given scope and sign it in on a fresh socket. */
async function rawDevice(scope: string, label: string) {
  const p = await host.arco("pair", "--scope", scope, "--label", label)
  const key = await newKeyPair(false)
  const paired = await (
    await fetch(`${base}/pair`, {
      method: "POST",
      body: JSON.stringify({ secret: p.secret, publicKey: await exportPublic(key.publicKey) }),
    })
  ).json()
  const s = await rawSocket()
  const ok = await s.request("auth", {
    deviceId: paired.deviceId,
    signature: await sign(key.privateKey, challengeText(hostId, s.challenge.nonce, paired.deviceId)),
  })
  expect(ok.ok).toBe(true)
  // pairing and signing in both tell the host's identity key.
  expect(paired.hostKey).toEqual(ok.result.hostKey)
  expect(isPublicJwk(ok.result.hostKey)).toBe(true)
  return { ...s, deviceId: paired.deviceId as string }
}

test("without the terminal scope a device watches terminals but can't type into them or take their size", async () => {
  const s = await rawDevice("operate", "phone")
  expect((await s.request("session.attach", { id: "nope", cols: 80, rows: 24, interactive: true })).error.reason).toBe(
    "forbidden",
  )
  expect((await s.request("session.resize", { channel: 1, cols: 80, rows: 24, claim: true })).error.reason).toBe(
    "forbidden",
  )
  expect((await s.request("script.run", {})).error.reason).toBe("forbidden")
  // a plain shell is a terminal; exact keys go only to a prompt an agent waits on, a few at a time.
  expect((await s.request("session.create", { agent: "shell", cwd: tmp })).error.reason).toBe("forbidden")
  expect((await s.request("session.send", { id: "nope", raw: "rm -rf ~\r" })).error.reason).toBe("forbidden")
  expect((await s.request("session.send", { id: "nope", raw: "1\r" })).error.reason).toBe("forbidden")
  // watching is reading: it reaches the handler, which finds no such session.
  expect((await s.request("session.attach", { id: "nope", cols: 80, rows: 24 })).error.reason).toBe("not_found")
  s.ws.close()
  await host.arco("devices", "rm", s.deviceId)
})

test("a full device can do what operate can't; revoking cuts a device off at once", async () => {
  const p = await host.arco("pair", "--scope", "full", "--label", "admin")
  expect(p.scopes).toEqual(["read", "operate", "terminal", "admin"])
  // a raw device with a key of its own.
  const key = await newKeyPair(false)
  const res = await fetch(`${base}/pair`, {
    method: "POST",
    body: JSON.stringify({ secret: p.secret, publicKey: await exportPublic(key.publicKey), label: "ignored" }),
  })
  const paired = await res.json()
  expect(paired.label).toBe("admin")
  const s = await rawSocket()
  const ok = await s.request("auth", {
    deviceId: paired.deviceId,
    signature: await sign(key.privateKey, challengeText(hostId, s.challenge.nonce, paired.deviceId)),
  })
  expect(ok.ok).toBe(true)
  const list = await s.request("devices.list")
  expect(list.result.map((d: any) => d.label).sort()).toEqual(["admin", "laptop", "phone"])
  expect(list.result.find((d: any) => d.label === "admin").connected).toBe(true)
  // hooks are this machine's own.
  expect((await s.request("hook", {})).error.reason).toBe("forbidden")

  const laptopId = list.result.find((d: any) => d.label === "laptop").id
  const rv = await s.request("devices.revoke", { id: laptopId })
  expect(rv.result.revoked).toBe(true)
  const after = await laptop.run("--host", "desk", "ls")
  expect(after.code).toBe(1)
  expect(after.err.reason).toBe("unauthorized")

  // the admin device revokes itself: its own socket closes.
  await s.request("devices.revoke", { id: paired.deviceId })
  for (let i = 0; i < 40 && !s.isClosed(); i++) await Bun.sleep(50)
  expect(s.isClosed()).toBe(true)
})

test("a paired browser takes the host's notices by web push, encrypted for it and signed by the host", async () => {
  const s = await rawDevice("operate", "browser")
  const got: { auth: string; body: Uint8Array; urgency: string | null }[] = []
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (req) => {
      got.push({
        auth: req.headers.get("authorization") ?? "",
        body: new Uint8Array(await req.arrayBuffer()),
        urgency: req.headers.get("urgency"),
      })
      return new Response(null, { status: 201 })
    },
  })
  try {
    const ua = await newReceiver()
    const { publicKey } = (await s.request("push.key")).result
    const endpoint = `http://127.0.0.1:${server.port}/push/1`
    // only an https endpoint (or this machine's own) is taken.
    expect((await s.request("push.subscribe", { endpoint: "http://10.1.2.3/x", ...ua })).error.reason).toBe(
      "invalid_arguments",
    )
    expect((await s.request("push.subscribe", { endpoint, ...ua })).result.subscribed).toBe(true)
    // the daemon's own notices go to it, with where to open them.
    const sent = (await s.request("notify.test")).result
    expect(sent.push).toBe(1)
    expect(got).toHaveLength(1)
    const { claims, key } = await verifyVapid(got[0]!.auth)
    expect(key).toBe(publicKey)
    expect(claims.aud).toBe(`http://127.0.0.1:${server.port}`)
    expect(got[0]!.urgency).toBe("high")
    const msg = JSON.parse(await ua.open(got[0]!.body))
    expect(msg.title).toContain("arco can reach you here")
    expect(msg.url).toBe(`/t/${hostId}/test`)
    // revoked: nothing more reaches it.
    await host.arco("devices", "rm", s.deviceId)
    const admin = await rawDevice("full", "admin2")
    expect((await admin.request("notify.test")).result.push).toBe(0)
    admin.ws.close()
    await host.arco("devices", "rm", admin.deviceId)
  } finally {
    server.stop(true)
  }
})

test("a paired machine set in the user's shell never reaches the daemon's agents", () => {
  expect(cleanInheritedEnv({ ARCO_HOST: "desk", PATH: "x" })).toEqual({ PATH: "x" })
})

test("serve off closes the listener", async () => {
  const st = await host.arco("serve", "off")
  expect(st.listening).toBe(false)
  const r = await fetch(`${base}/health`).then(
    () => "answered",
    () => "refused",
  )
  expect(r).toBe("refused")
})
