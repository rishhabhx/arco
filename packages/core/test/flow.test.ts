/**
 * flow control: a connection that can't keep up (more than HIGH_WATER unsent) skips terminal output and holds its
 * sessions' updates, the latest of each; once under LOW_WATER it gets what waited and the screen as it is now.
 * responses and other events always go.
 */
import { expect, test } from "bun:test"
import { FrameDecoder, type Message } from "../src/protocol.ts"
import { HIGH_WATER, onDrain, sendMessage, sendOutput } from "../src/daemon/flow.ts"
import type { Channel, Conn } from "../src/daemon/shared.ts"

function fakeConn() {
  const frames: ({ channel: number; text: string } | Message)[] = []
  const dec = new FrameDecoder()
  let unsent = 0
  const conn = {
    socket: {
      write(b: Uint8Array) {
        for (const f of dec.push(b))
          frames.push(f.type === 2 ? { channel: f.channel, text: new TextDecoder().decode(f.data) } : f.msg)
      },
      destroyed: false,
      destroy() {},
      buffered: () => unsent,
    },
    channels: new Map(),
    behind: false,
    held: new Map(),
  } as unknown as Conn
  const ch = {
    id: 7,
    conn,
    pending: null,
    rt: { mirror: { snapshot: async () => "SCREEN NOW" } },
  } as unknown as Channel
  conn.channels.set(7, ch)
  return { conn, ch, frames, setUnsent: (n: number) => (unsent = n) }
}

const evt = (event: string, data: unknown): Message => ({ t: "evt", event, data })

test("a connection keeping up gets everything as it comes", () => {
  const { conn, ch, frames } = fakeConn()
  sendOutput(ch, new TextEncoder().encode("a"))
  sendMessage(conn, evt("session.updated", { id: "s1", n: 1 }))
  expect(frames).toEqual([{ channel: 7, text: "a" }, evt("session.updated", { id: "s1", n: 1 })])
  expect(conn.behind).toBe(false)
})

test("one that falls behind skips output, keeps the latest update of each session, and catches up with a fresh screen", async () => {
  const { conn, ch, frames, setUnsent } = fakeConn()
  setUnsent(HIGH_WATER + 1)
  sendOutput(ch, new TextEncoder().encode("lost"))
  sendMessage(conn, evt("session.updated", { id: "s1", n: 1 }))
  sendMessage(conn, evt("session.updated", { id: "s1", n: 2 }))
  sendMessage(conn, evt("session.updated", { id: "s2", n: 1 }))
  // a response, or another event, is never held.
  sendMessage(conn, { t: "res", id: 1, ok: true, result: null })
  sendMessage(conn, evt("chat.item", { id: "c" }))
  expect(conn.behind).toBe(true)
  expect(frames).toEqual([{ t: "res", id: 1, ok: true, result: null }, evt("chat.item", { id: "c" })])

  // still too much unsent: nothing moves yet.
  onDrain(conn)
  expect(conn.behind).toBe(true)

  setUnsent(0)
  onDrain(conn)
  await Bun.sleep(10)
  expect(conn.behind).toBe(false)
  expect(frames.slice(2)).toEqual([
    evt("session.updated", { id: "s1", n: 2 }),
    evt("session.updated", { id: "s2", n: 1 }),
    { channel: 7, text: "\x1b[0m\x1b[H\x1b[2JSCREEN NOW" },
  ])
  sendOutput(ch, new TextEncoder().encode("live"))
  expect(frames.at(-1)).toEqual({ channel: 7, text: "live" })
})

test("the local socket (which doesn't say what it holds) is never behind", () => {
  const { conn, ch, frames } = fakeConn()
  ;(conn.socket as { buffered?: unknown }).buffered = undefined
  for (let i = 0; i < 100; i++) sendOutput(ch, new Uint8Array(HIGH_WATER / 10))
  expect(conn.behind).toBe(false)
  expect(frames).toHaveLength(100)
})
