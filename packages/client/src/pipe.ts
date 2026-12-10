/**
 * the two ways a device's frames reach a host, behind one shape:
 *
 * - direct: a WebSocket to the host's listener (on this network, a tailnet or a tunnel). the host challenges, the
 *   device signs (connection.ts).
 * - relay: a WebSocket to a relay, in the room named by the host's identity key. the device checks the host's key
 *   and signs in by the end-to-end handshake (core's e2e.ts), so the pipe opens already signed in; every frame
 *   after is sealed, and the relay can't read or change one.
 *
 * frames are a byte stream (FrameDecoder), so the host may send one in pieces.
 */
import { deviceHandshake, type E2eChannel } from "@arco/core/remote/e2e"
import { type PublicJwk, thumbprint } from "@arco/core/remote/keys"
import { CLOSE, relayBase } from "@arco/core/remote/relay-wire"
import type { DeviceKey } from "./storage.ts"

export type Route = "direct" | "relay"

export interface Pipe {
  readonly route: Route
  /** open: frames can go (through a relay, once the handshake is done). */
  readonly open: boolean
  send(bytes: Uint8Array): void
  close(): void
  onopen: (() => void) | null
  onbytes: ((bytes: Uint8Array) => void) | null
  /** refused: the host (or the relay) turned this device away, and trying again won't help. */
  onclose: ((why: { refused: boolean; reason: string; opened: boolean }) => void) | null
}

export function directPipe(Ws: typeof WebSocket, url: string): Pipe {
  const ws = new Ws(`${url.replace(/^http/, "ws")}/ws`)
  ws.binaryType = "arraybuffer"
  let opened = false
  const pipe: Pipe = {
    route: "direct",
    get open() {
      return ws.readyState === 1
    },
    send: (b) => ws.send(b),
    close: () => {
      pipe.onopen = pipe.onbytes = pipe.onclose = null
      try {
        ws.close()
      } catch {}
    },
    onopen: null,
    onbytes: null,
    onclose: null,
  }
  ws.onopen = () => {
    opened = true
    pipe.onopen?.()
  }
  ws.onmessage = (e) => {
    if (e.data instanceof ArrayBuffer) pipe.onbytes?.(new Uint8Array(e.data))
  }
  ws.onerror = () => {}
  ws.onclose = (e) => pipe.onclose?.({ refused: false, reason: e.reason, opened })
  return pipe
}

export function relayPipe(
  Ws: typeof WebSocket,
  o: { relay: string; hostId: string; hostKey: PublicJwk; deviceId: string; key: DeviceKey },
): Pipe {
  let ws: WebSocket | null = null
  let channel: E2eChannel | null = null
  let closed = false
  let inbound = Promise.resolve()
  let outbound = Promise.resolve()
  const fail = (reason: string, refused = false) => {
    if (closed) return
    closed = true
    try {
      ws?.close()
    } catch {}
    pipe.onclose?.({ refused, reason, opened: channel !== null })
  }
  const pipe: Pipe = {
    route: "relay",
    get open() {
      return channel !== null && !closed && ws?.readyState === 1
    },
    send: (b) => {
      const ch = channel
      if (!ch || closed) return
      outbound = outbound
        .then(async () => {
          const sealed = await ch.seal(b)
          if (!closed) ws?.send(sealed)
        })
        .catch(() => fail("Couldn't seal a message."))
    },
    close: () => {
      pipe.onopen = pipe.onbytes = pipe.onclose = null
      closed = true
      try {
        ws?.close()
      } catch {}
    },
    onopen: null,
    onbytes: null,
    onclose: null,
  }

  void (async () => {
    let url: string
    let hs: Awaited<ReturnType<typeof deviceHandshake>>
    try {
      url = `${relayBase(o.relay)}/connect?room=${await thumbprint(o.hostKey)}`
      hs = await deviceHandshake({ hostId: o.hostId, deviceId: o.deviceId })
    } catch (e) {
      return fail((e as Error).message)
    }
    if (closed) return
    const s = new Ws(url)
    ws = s
    s.binaryType = "arraybuffer"
    s.onopen = () => s.send(JSON.stringify(hs.hello))
    s.onerror = () => {}
    s.onclose = (e) =>
      fail(
        e.code === CLOSE.hostOffline
          ? "The host isn't connected to its relay."
          : e.code === CLOSE.refused
            ? e.reason || "The host turned this device away."
            : e.reason || "The relay connection closed.",
        e.code === CLOSE.refused,
      )
    const handle = async (data: unknown) => {
      if (closed) return
      if (!channel) {
        if (typeof data !== "string") return fail("The host's answer isn't an arco handshake.")
        try {
          const done = await hs.finish(JSON.parse(data), o.hostKey, o.key.privateKey)
          s.send(JSON.stringify(done.auth))
          channel = done.channel
        } catch (e) {
          // the one that answered doesn't hold the host's key: not the host this device paired with.
          return fail((e as Error).message, true)
        }
        // not awaited: what onopen waits for (the answer to hello) comes through this same queue.
        pipe.onopen?.()
        return
      }
      if (!(data instanceof ArrayBuffer)) return fail("The host sent something that isn't sealed.")
      let plain: Uint8Array
      try {
        plain = await channel.open(new Uint8Array(data))
      } catch {
        return fail("A message from the host didn't open: the connection was tampered with.")
      }
      pipe.onbytes?.(plain)
    }
    s.onmessage = (e) => {
      inbound = inbound.then(() => handle(e.data))
    }
  })()
  return pipe
}
