/**
 * a host reached through a relay: the daemon keeps a connection to the relay in its room, a paired device comes
 * through the relay and signs in by the end-to-end handshake, and everything after is sealed. a device that isn't
 * paired, or is revoked, gets nothing; the relay never sees a frame in the clear.
 */
import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { removeWhenFree } from "../../core/test/support/cleanup.ts"
import { deviceHandshake } from "../../core/src/remote/e2e.ts"
import { exportPublic, newKeyPair, thumbprint, type PublicJwk } from "../../core/src/remote/keys.ts"
import { encodeJson, FrameDecoder } from "../../core/src/protocol.ts"
import { CLOSE } from "../../core/src/remote/relay-wire.ts"
import { startRelay } from "../../../services/relay/src/bun.ts"
import { cli, isolatedEnv } from "./harness.ts"
import { Catalog, Connection, memoryStorage } from "../../client/src/index.ts"

const tmp = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "arco-relay-")))
const env = isolatedEnv(path.join(tmp, "host"), "relay-host", {
  extra: { ARCO_REMOTE_PORT: "0", ARCO_NOTIFY_LOG: path.join(tmp, "notices.jsonl") },
})
const host = cli(env, () => tmp)
// another machine running arco, paired with the host as a device.
const laptop = cli(isolatedEnv(path.join(tmp, "laptop"), "relay-laptop"), () => tmp)
// the relay serves a stand-in of the web app: a pairing link opens on it.
const web = path.join(tmp, "web")
mkdirSync(web, { recursive: true })
writeFileSync(path.join(web, "index.html"), "<!doctype html><title>arco</title>")
const relay = startRelay({ port: 0, web })
// everything the relay forwards, to show none of it is readable.
const seen: Uint8Array[] = []
let base = ""
let hostId = ""
let hostKey: PublicJwk

async function until<T>(fn: () => Promise<T | null | undefined | false> | T | null | undefined | false, ms = 8000) {
  for (const end = Date.now() + ms; Date.now() < end; ) {
    const v = await fn()
    if (v) return v
    await Bun.sleep(100)
  }
  throw new Error("timed out")
}

/** a device that reaches the host only through the relay: the handshake, then sealed frames. */
async function viaRelay(deviceId: string, key: CryptoKey) {
  const room = await thumbprint(hostKey)
  const ws = new WebSocket(`${relay.url.replace("http", "ws")}/connect?room=${room}`)
  ws.binaryType = "arraybuffer"
  const inbox: (string | Uint8Array)[] = []
  let closed: number | null = null
  ws.onmessage = (e) => {
    const d = typeof e.data === "string" ? e.data : new Uint8Array(e.data)
    if (typeof d !== "string") seen.push(d)
    inbox.push(d)
  }
  ws.onclose = (e) => (closed = e.code)
  await new Promise((r) => (ws.onopen = r))
  const hs = await deviceHandshake({ hostId, deviceId })
  ws.send(JSON.stringify(hs.hello))
  const reply = await until(() => inbox.shift() ?? (closed !== null && "closed"), 5000)
  if (reply === "closed") return { closed: () => closed, request: async () => null }
  const { auth, channel } = await hs.finish(JSON.parse(reply as string), hostKey, key)
  ws.send(JSON.stringify(auth))
  const dec = new FrameDecoder()
  const msgs: any[] = []
  let id = 0
  const pump = async () => {
    while (inbox.length) {
      const sealed = inbox.shift() as Uint8Array
      for (const f of dec.push(await channel.open(sealed))) if (f.type === 1) msgs.push(f.msg)
    }
  }
  const request = async (method: string, params: unknown = {}) => {
    const rid = ++id
    ws.send(await channel.seal(encodeJson({ t: "req", id: rid, method, params })))
    return until(async () => {
      await pump()
      const i = msgs.findIndex((m) => m.t === "res" && m.id === rid)
      return i >= 0 ? msgs.splice(i, 1)[0] : closed !== null ? { closed } : null
    })
  }
  return { closed: () => closed, request }
}

/** the pairing link at the host's own address (the relay's comes first). */
const direct = (p: { urls: string[] }) => p.urls.find((u) => !u.startsWith(relay.url))!

async function pairDevice(label: string) {
  const p = await host.arco("pair", "--scope", "operate", "--label", label)
  base = direct(p).split("/#")[0]!
  const key = await newKeyPair(false)
  const paired = await (
    await fetch(`${base}/pair`, {
      method: "POST",
      body: JSON.stringify({ secret: p.secret, publicKey: await exportPublic(key.publicKey), label }),
    })
  ).json()
  return { key, deviceId: paired.deviceId as string }
}

beforeAll(async () => {
  const st = await host.arco("serve", "on", "--relay", relay.url)
  hostId = st.hostId
  expect(st.relay.url).toBe(relay.url)
  // connected once the relay knows the host by its key.
  const on = await until(async () => {
    const s = await host.arco("serve")
    return s.relay?.connected && s
  })
  expect(on.relay.error).toBeNull()
  const health = await (await fetch(`${on.urls[0]}/health`)).json()
  hostKey = health.hostKey
})

afterAll(async () => {
  await host.run("daemon", "stop")
  relay.stop()
  await Bun.sleep(400)
  await removeWhenFree(tmp)
})

test("a paired device reaches its host through the relay, signed in by the handshake, every frame sealed", async () => {
  const d = await pairDevice("phone")
  const s = await viaRelay(d.deviceId, d.key.privateKey)
  const hello = await s.request("hello", { client: "test", pid: 0 })
  expect(hello.ok).toBe(true)
  const ls = await s.request("session.list")
  expect(ls.ok).toBe(true)
  // the device shows as connected, and what it can do is its scopes: operate isn't admin.
  expect((await host.arco("serve")).connected).toContain(d.deviceId)
  expect((await s.request("devices.list")).error.reason).toBe("forbidden")
  // nothing the relay carried reads as a frame.
  const text = new TextDecoder().decode(Buffer.concat(seen))
  expect(text).not.toContain('"t":"res"')
  expect(seen.length).toBeGreaterThan(0)
})

test("a device the host doesn't know, or revoked, is turned away", async () => {
  const stranger = await newKeyPair(false)
  const s = await viaRelay("d_nobody", stranger.privateKey)
  await until(() => s.closed() !== null)
  expect(s.closed()).toBe(CLOSE.refused)

  const d = await pairDevice("tablet")
  const live = await viaRelay(d.deviceId, d.key.privateKey)
  expect((await live.request("hello", { client: "test", pid: 0 })).ok).toBe(true)
  await host.arco("devices", "rm", d.deviceId)
  await until(() => live.closed() !== null)
  const again = await viaRelay(d.deviceId, d.key.privateKey)
  await until(() => again.closed() !== null)
  expect(again.closed()).toBe(CLOSE.refused)
})

test("a device's app falls back to the relay when the host's address doesn't answer", async () => {
  const storage = memoryStorage()
  const catalog = new Catalog(storage, { label: "browser", platform: "test" })
  await catalog.open()
  try {
    const p = await host.arco("pair", "--label", "browser")
    const view = await catalog.pair(direct(p))
    // pairing told it the host's relay and key.
    expect(view.host.relay).toBe(relay.url)
    expect(view.host.hostKey).toEqual(hostKey)
    await until(() => view.conn.phase === "live")
    expect(view.conn.state.get().route).toBe("direct")

    // the same host, its address out of reach (a phone away from home): the relay carries it.
    const away = new Connection({ ...view.host, url: "http://127.0.0.1:9" }, (await storage.loadKey())!)
    away.start()
    try {
      await until(() => away.phase === "live", 15_000)
      expect(away.state.get().route).toBe("relay")
      expect((await away.request("daemon.info")).pid).toBeGreaterThan(0)
      // a terminal's screen comes through too, as DATA frames.
      const sh = (await host.arco("new", "--agent", "shell", "--no-worktree", "--title", "through the relay")).session
      let screen = ""
      const att = away.attach(sh.id, { cols: 80, rows: 24, onData: (d) => (screen += new TextDecoder().decode(d)) })
      await until(() => screen.includes("\x1b[2J"))
      att.detach()
      await host.arco("rm", sh.id, "--force")
    } finally {
      away.stop()
    }
  } finally {
    catalog.close()
  }
}, 30_000)

test("a device that can't reach the host pairs through its relay, the host's key checked before the secret goes", async () => {
  const p = await host.arco("pair", "--label", "far phone")
  const link = new URL(direct(p))
  const frag = new URLSearchParams(link.hash.slice(1))
  expect(frag.get("relay")).toBe(relay.url)
  expect(frag.get("key")).toBe(await thumbprint(hostKey))
  // the address in the link out of reach.
  const away = `http://127.0.0.1:9/${link.hash}`

  // a link whose key isn't the host's: whoever answers is refused, and the secret never goes.
  const storage = memoryStorage()
  const catalog = new Catalog(storage, { label: "far phone", platform: "test" })
  await catalog.open()
  try {
    const forged = away.replace(`key=${frag.get("key")}`, `key=${"A".repeat(43)}`)
    await expect(catalog.pair(forged)).rejects.toThrow(/isn't connected|closed/)

    const view = await catalog.pair(away)
    expect(view.host).toMatchObject({ relay: relay.url, hostKey, label: os.hostname(), scopes: ["read", "operate"] })
    const devices = await host.arco("devices")
    expect(devices.find((x: any) => x.id === view.host.deviceId)).toMatchObject({
      label: "far phone",
      pairedVia: "relay",
    })
    // the link worked once.
    await expect(new Catalog(memoryStorage()).pair(away)).rejects.toThrow(/unknown, used or expired/)
    await until(() => view.conn.phase === "live", 15_000)
    expect(view.conn.state.get().route).toBe("relay")
  } finally {
    catalog.close()
  }
}, 30_000)

test("a relay that serves the web app comes first in pairing links, and a device paired there uses the relay", async () => {
  expect(await (await fetch(`${relay.url}/health`)).json()).toMatchObject({ app: "arco-relay", web: true })
  // any route of the app is its page, with the app's headers.
  const page = await fetch(`${relay.url}/t/some/thread`)
  expect(await page.text()).toContain("<title>arco</title>")
  expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'")

  const p = await until(async () => {
    const p = await host.arco("pair", "--label", "relay page")
    return p.urls[0].startsWith(`${relay.url}/#pair=`) && p
  })
  const storage = memoryStorage()
  const catalog = new Catalog(storage, { label: "relay page", platform: "test" })
  await catalog.open()
  try {
    const routes: (string | null)[] = []
    const view = await catalog.pair(p.urls[0])
    expect(view.host.url).toBe(relay.url)
    view.conn.state.subscribe((st) => routes.push(st.route))
    await until(() => view.conn.phase === "live", 15_000)
    // straight to the relay: its address is the relay's, so there's no direct try first.
    expect(view.conn.state.get().route).toBe("relay")
    expect(routes).not.toContain("direct")
  } finally {
    catalog.close()
  }
}, 30_000)

test("arco on another machine pairs and runs commands through the relay", async () => {
  // a link that opens on the relay's page: the host's address isn't in it at all.
  const p = await host.arco("pair", "--label", "laptop")
  expect(p.urls[0].startsWith(relay.url)).toBe(true)
  const added = await laptop.arco("hosts", "add", p.urls[0], "--name", "far")
  expect(added).toMatchObject({ name: "far", url: relay.url, relay: relay.url, hostKey, scopes: ["read", "operate"] })
  const ls = await laptop.arco("--host", "far", "ls")
  expect(Array.isArray(ls.sessions)).toBe(true)
  const devices = await host.arco("devices")
  expect(devices.find((x: any) => x.id === added.deviceId)).toMatchObject({ pairedVia: "relay" })

  // one paired at the host's address goes through the relay when that address stops answering.
  const q = await host.arco("pair", "--label", "laptop 2")
  const other = cli(isolatedEnv(path.join(tmp, "laptop2"), "relay-laptop2"), () => tmp)
  const near = await other.arco("hosts", "add", direct(q), "--name", "near")
  expect(near.relay).toBe(relay.url)
  const hostsFile = path.join(tmp, "laptop2", "home", "hosts.json")
  const saved = JSON.parse(readFileSync(hostsFile, "utf8"))
  saved[0].url = "http://127.0.0.1:9"
  writeFileSync(hostsFile, JSON.stringify(saved))
  expect(Array.isArray((await other.arco("--host", "near", "ls")).sessions)).toBe(true)
}, 60_000)

test("--no-relay leaves the relay; the host's room goes with it", async () => {
  const st = await host.arco("serve", "--no-relay")
  expect(st.relay).toBeNull()
  const room = await thumbprint(hostKey)
  await until(() => !relay.rooms.get(room)?.online)
})
