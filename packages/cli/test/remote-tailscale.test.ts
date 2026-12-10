/**
 * arco serve on --tailscale: arco has Tailscale's CLI (a stand-in here, fake-tailscale.cjs) serve the listener at
 * https://<machine name> on the tailnet, puts that address first in pairing links, lets a page served there open a
 * socket, and takes it down again with arco serve off. a tailnet without HTTPS certificates is said plainly.
 */
import { afterAll, expect, test } from "bun:test"
import path from "node:path"
import os from "node:os"
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { removeWhenFree } from "../../core/test/support/cleanup.ts"
import { cli, installFake, isolatedEnv } from "./harness.ts"

const tmp = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "arco-tailscale-")))
const bin = path.join(tmp, "bin")
const state = path.join(tmp, "tailscale.json")
const canRun = Boolean(Bun.which("node"))
installFake(bin, "tailscale", "fake-tailscale.cjs")
const env = isolatedEnv(tmp, "tailscale", { bin, extra: { ARCO_REMOTE_PORT: "0", FAKE_TAILSCALE_STATE: state } })
const { arco, run } = cli(env, () => tmp)
const setState = (s: unknown) => writeFileSync(state, JSON.stringify(s))
const tsState = () => JSON.parse(readFileSync(state, "utf8"))
const calls = (): string[][] =>
  existsSync(`${state}.calls`)
    ? readFileSync(`${state}.calls`, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : []

afterAll(async () => {
  await run("daemon", "stop")
  await Bun.sleep(400)
  await removeWhenFree(tmp)
})

test.skipIf(!canRun)("a tailnet without HTTPS certificates is said plainly, and nothing is served", async () => {
  setState({ status: { BackendState: "Running", Self: { DNSName: "desk.tail1234.ts.net.", CapMap: {} } } })
  const r = await run("serve", "on", "--tailscale")
  expect(r.code).toBe(1)
  expect(r.err.reason).toBe("tailscale_https_off")
  expect(calls().some((c) => c[0] === "serve")).toBe(false)
})

test.skipIf(!canRun)(
  "serve on --tailscale serves the listener on the tailnet and pairs devices with that address",
  async () => {
    setState({
      status: { BackendState: "Running", Self: { DNSName: "desk.tail1234.ts.net.", CapMap: { https: null } } },
    })
    const st = await arco("serve", "on", "--tailscale")
    expect(st).toMatchObject({ listening: true, publicUrl: "https://desk.tail1234.ts.net", tailscale: true })
    expect(tsState().serving).toBe(`http://127.0.0.1:${st.port}`)
    expect(calls().find((c) => c[0] === "serve")).toEqual([
      "serve",
      "--bg",
      "--https=443",
      `http://127.0.0.1:${st.port}`,
    ])

    const p = await arco("pair")
    expect(p.urls[0]).toStartWith("https://desk.tail1234.ts.net/#pair=")
    expect(p.urls[1]).toStartWith(`http://127.0.0.1:${st.port}/#pair=`)

    // a page served at the tailnet address may open a socket; one from anywhere else may not.
    const ws = (origin: string) =>
      fetch(`http://127.0.0.1:${st.port}/ws`, { headers: { origin, upgrade: "websocket", connection: "Upgrade" } })
    expect((await ws("https://evil.example")).status).toBe(403)
    expect((await ws("https://desk.tail1234.ts.net")).status).not.toBe(403)
  },
)

test.skipIf(!canRun)("serve off takes tailscale serve down too", async () => {
  const st = await arco("serve", "off")
  expect(st).toMatchObject({ listening: false, publicUrl: null, tailscale: false })
  expect(tsState().serving).toBeUndefined()
})

test.skipIf(!canRun)("an address of your own (a tunnel, a domain) goes first in pairing links instead", async () => {
  const st = await arco("serve", "on", "--url", "https://arco.example.com/")
  expect(st.publicUrl).toBe("https://arco.example.com")
  const p = await arco("pair")
  expect(p.urls[0]).toStartWith("https://arco.example.com/#pair=")
  const bad = await run("serve", "--url", "not a url")
  expect(bad.err.reason).toBe("invalid_arguments")
})
