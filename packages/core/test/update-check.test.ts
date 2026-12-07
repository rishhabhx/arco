/**
 * looking for a newer arco: the registry is asked for the latest version and the answer kept, so it isn't asked again
 * for six hours unless forced; the update screen is due once per newer version, a day after "not now" and never for a
 * skipped one; ARCO_NO_UPDATE_CHECK and [updates] check = false turn looking off; and how each kind of install updates.
 */
import { afterAll, beforeAll, expect, test } from "bun:test"
import path from "node:path"
import os from "node:os"
import { mkdtempSync, rmSync } from "node:fs"
import {
  CHECK_EVERY_MS,
  checkForUpdate,
  howToUpdate,
  knownUpdate,
  LATER_MS,
  skipVersion,
  updateChecksOn,
  updateLater,
  updateOfferDue,
} from "../src/platform/update-check.ts"
import { loadUserConfig, saveUpdates } from "../src/platform/config.ts"
import { VERSION } from "../src/version.ts"

const tmp = mkdtempSync(path.join(os.tmpdir(), "arco-update-check-"))
const saved = { home: process.env.ARCO_HOME, registry: process.env.NPM_CONFIG_REGISTRY }
let latest = "9.9.9"
let asked = 0
let server: ReturnType<typeof Bun.serve>

beforeAll(() => {
  process.env.ARCO_HOME = tmp
  server = Bun.serve({
    port: 0,
    fetch(req) {
      const u = new URL(req.url)
      if (u.pathname !== "/arcocode/latest") return new Response("not found", { status: 404 })
      asked++
      return Response.json({ name: "arcocode", version: latest })
    },
  })
  process.env.NPM_CONFIG_REGISTRY = `http://127.0.0.1:${server.port}`
})
afterAll(() => {
  server?.stop(true)
  for (const [k, v] of [
    ["ARCO_HOME", saved.home],
    ["NPM_CONFIG_REGISTRY", saved.registry],
  ] as const) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  rmSync(tmp, { recursive: true, force: true })
})

test("the registry's latest is kept and not asked again for six hours, unless forced", async () => {
  expect(knownUpdate()).toMatchObject({ current: VERSION, latest: null, newer: false, checkedAt: null })
  const n = await checkForUpdate()
  expect(n).toMatchObject({ current: VERSION, latest: "9.9.9", newer: true, skipped: false })
  expect(asked).toBe(1)
  expect(Date.now() - n.checkedAt!).toBeLessThan(CHECK_EVERY_MS)

  latest = "9.9.10"
  expect((await checkForUpdate()).latest).toBe("9.9.9")
  expect(asked).toBe(1)
  expect((await checkForUpdate({ force: true })).latest).toBe("9.9.10")
  expect(asked).toBe(2)
  expect(knownUpdate().latest).toBe("9.9.10")

  // a registry that says this arco is the newest.
  latest = VERSION
  expect(await checkForUpdate({ force: true })).toMatchObject({ latest: VERSION, newer: false })
})

test("the update screen is due once per newer version: a day after not now, never for a skipped one", async () => {
  latest = "9.9.11"
  const n = await checkForUpdate({ force: true })
  const now = Date.now()
  expect(updateOfferDue(n, now)).toBe(true)
  updateLater(now)
  expect(updateOfferDue(n, now + 60_000)).toBe(false)
  expect(updateOfferDue(n, now + LATER_MS + 1)).toBe(true)
  skipVersion("9.9.11")
  expect(knownUpdate().skipped).toBe(true)
  expect(updateOfferDue(knownUpdate(), now + LATER_MS + 1)).toBe(false)
  // a later one brings it back.
  latest = "9.9.12"
  const later = await checkForUpdate({ force: true })
  expect(later.skipped).toBe(false)
  expect(updateOfferDue(later, now + LATER_MS + 1)).toBe(true)
})

test("looking can be turned off, by config or the environment", () => {
  expect(updateChecksOn()).toBe(true)
  saveUpdates({ check: false })
  expect(loadUserConfig().updates).toEqual({ check: false, auto: false })
  expect(updateChecksOn()).toBe(false)
  saveUpdates({ check: true })
  process.env.ARCO_NO_UPDATE_CHECK = "1"
  try {
    expect(updateChecksOn()).toBe(false)
  } finally {
    delete process.env.ARCO_NO_UPDATE_CHECK
  }
})

test("how each kind of install updates: arco itself, or a command for its owner", () => {
  expect(howToUpdate("npm", "9.9.9")).toEqual({ self: true, command: "arco update" })
  expect(howToUpdate("standalone", "9.9.9")).toEqual({ self: true, command: "arco update" })
  expect(howToUpdate("source", "9.9.9")).toEqual({ self: false, command: "git pull" })
  expect(howToUpdate("npx", "9.9.9")).toEqual({ self: false, command: "npx arcocode@9.9.9" })
  expect(howToUpdate("project", "9.9.9")).toEqual({ self: false, command: "npm install arcocode@9.9.9" })
})
