/**
 * the client runtime (packages/client) against a real daemon over its WebSocket listener: a device pairs from the
 * link, signs in with a key it can't export, sees sessions live, follows the daemon through a restart (asking for
 * its sessions again, its attached terminal attached again), never replays a request made while not live, and
 * stops retrying once it's revoked.
 */
import { afterAll, beforeAll, expect, test } from "bun:test"
import path from "node:path"
import os from "node:os"
import { mkdtempSync, realpathSync } from "node:fs"
import { removeWhenFree } from "../../core/test/support/cleanup.ts"
import { cli, isolatedEnv } from "./harness.ts"
import { Catalog, memoryStorage, type RequestError, type HostView } from "../../client/src/index.ts"

const tmp = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "arco-client-")))
// a fixed port: the daemon comes back on it after a restart, as a real one does.
const port = String(20000 + (process.pid % 20000))
const env = isolatedEnv(tmp, "client", { extra: { ARCO_REMOTE_PORT: port } })
const { arco, run } = cli(env, () => tmp)

const storage = memoryStorage()
const catalog = new Catalog(storage, { label: "test phone", platform: "test" })
let view: HostView

async function until<T>(what: string, fn: () => T | undefined | null | false, ms = 15_000): Promise<T> {
  for (const end = Date.now() + ms; Date.now() < end; ) {
    const v = fn()
    if (v) return v
    await Bun.sleep(50)
  }
  throw new Error(`timed out waiting for ${what}`)
}

beforeAll(async () => {
  await catalog.open()
})

afterAll(async () => {
  catalog.close()
  await run("daemon", "stop")
  await Bun.sleep(400)
  await removeWhenFree(tmp)
}, 60_000)

test("a device pairs from the link with a key it can't export, and sees the host's sessions live", async () => {
  const p = await arco("pair", "--label", "phone")
  view = await catalog.pair(p.urls[0])
  expect(view.host.scopes).toEqual(["read", "operate"])
  // the host's identity key is kept with it, as /health tells it.
  const health = await (await fetch(`${p.urls[0].split("/#")[0]}/health`)).json()
  expect(view.host.hostKey).toEqual(health.hostKey)
  expect((await storage.loadHosts())[0]?.hostKey).toEqual(health.hostKey)
  const key = await storage.loadKey()
  expect(key?.privateKey.extractable).toBe(false)

  await until("live", () => view.conn.phase === "live")
  await until("synced", () => view.sessions.get().synced)
  expect(view.sessions.get().sessions).toEqual([])

  // a session started on the host shows up on the device.
  const s = (await arco("new", "--agent", "shell", "--no-worktree", "--title", "from the host")).session
  const seen = await until("the session", () => view.sessions.get().sessions.find((x) => x.id === s.id))
  expect(seen.title).toBe("from the host")
  expect(catalog.allSessions().map((x) => x.session.id)).toContain(s.id)

  // the device watches its terminal (no typing: operate can't).
  let screen = ""
  const att = view.conn.attach(s.id, { cols: 80, rows: 24, onData: (d) => (screen += new TextDecoder().decode(d)) })
  await until("the screen", () => screen.includes("\x1b[2J"))
  // typing into a shell needs the terminal scope.
  const typed = await view.conn.request("session.send", { id: s.id, text: "echo hi" }).catch((e) => e)
  expect((typed as RequestError).reason).toBe("forbidden")
  ;(globalThis as any).__att = att
}, 60_000)

test("it follows the daemon through a restart: sessions asked again, the terminal attached again", async () => {
  const before = view.conn.state.get().liveSince!
  let screens = 0
  const att = view.conn.attach(view.sessions.get().sessions[0]!.id, {
    cols: 80,
    rows: 24,
    onData: (d) => {
      if (new TextDecoder().decode(d).includes("\x1b[2J")) screens++
    },
  })
  await until("first screen", () => screens >= 1)
  await arco("daemon", "restart")
  await until("live again", () => view.conn.phase === "live" && view.conn.state.get().liveSince! > before, 30_000)
  await until("synced again", () => view.sessions.get().synced)
  await until("the screen again", () => screens >= 2)
  att.detach()
  ;(globalThis as any).__att?.detach()
}, 60_000)

test("a request made while not live fails at once and isn't sent later", async () => {
  view.conn.stop()
  const r = await view.conn.request("session.list", {}).catch((e) => e)
  expect((r as RequestError).reason).toBe("offline")
  view.conn.start()
  await until("live", () => view.conn.phase === "live")
}, 60_000)

test("wake probes a live connection and keeps it", async () => {
  const since = view.conn.state.get().liveSince
  await view.conn.wake()
  expect(view.conn.phase).toBe("live")
  expect(view.conn.state.get().liveSince).toBe(since)
}, 60_000)

test("a revoked device stops retrying and says why", async () => {
  await arco("devices", "rm", view.host.deviceId)
  await until("unauthorized", () => view.conn.phase === "unauthorized", 30_000)
  expect(view.conn.state.get().error).toMatch(/isn't paired|revoked/)
  await Bun.sleep(1500)
  expect(view.conn.phase).toBe("unauthorized")
}, 60_000)
