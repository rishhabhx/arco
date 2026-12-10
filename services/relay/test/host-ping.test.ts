/**
 * a host's connection to its relay can die without either side hearing: pinged, and two pings unanswered, the host
 * gives it up and connects again.
 */
import { afterAll, expect, test } from "bun:test"
import { newKeyPair, exportPublic } from "../../../packages/core/src/remote/keys.ts"
import { PING } from "../../../packages/core/src/remote/relay-wire.ts"
import { RelayLink } from "../../../packages/core/src/remote/relay.ts"
import { startRelay } from "../src/bun.ts"

const relay = startRelay({ port: 0 })
afterAll(() => relay.stop())

test("a relay that stops answering pings is given up on and connected to again", async () => {
  const pair = await newKeyPair(false)
  const key = { privateKey: pair.privateKey, publicJwk: await exportPublic(pair.publicKey) }
  const logs: string[] = []
  let opened = 0
  let deaf = true
  // a WebSocket whose first connection goes quiet once it's in: its pings get no answer, as if the network dropped it.
  class Flaky extends WebSocket {
    private quiet: boolean
    constructor(url: string | URL) {
      super(url)
      this.quiet = String(url).includes("/host") && ++opened === 1
    }
    override send(data: string | ArrayBufferLike | ArrayBufferView | Blob) {
      if (this.quiet && deaf && data === PING) return
      super.send(data)
    }
  }
  const link = new RelayLink(
    relay.url,
    {
      identity: async () => key,
      pair: async () => ({ ok: false }),
      connect: () => {
        throw new Error("no devices here")
      },
      onBytes: () => {},
      onClose: () => {},
      log: (...m: unknown[]) => void logs.push(m.join(" ")),
    } as unknown as ConstructorParameters<typeof RelayLink>[1],
    Flaky as unknown as typeof WebSocket,
    50,
  )
  link.start()
  try {
    for (let i = 0; i < 100 && !link.state().connected; i++) await Bun.sleep(20)
    expect(link.state().connected).toBe(true)
    // three ping intervals go by unanswered: it's given up on, and (after a second's wait) a new connection is made.
    for (let i = 0; i < 150 && opened < 2; i++) await Bun.sleep(20)
    expect(logs.some((l) => l.includes("no answer from the relay"))).toBe(true)
    deaf = false
    for (let i = 0; i < 150 && !(opened >= 2 && link.state().connected); i++) await Bun.sleep(20)
    expect(opened).toBe(2)
    expect(link.state().connected).toBe(true)
  } finally {
    link.stop()
  }
})
