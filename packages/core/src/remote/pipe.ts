/**
 * the two ways a device's frames reach a host, behind one shape (the web app's client and the CLI's arco --host
 * both use these):
 *
 * - direct: a WebSocket to the host's listener (on this network, a tailnet or a tunnel). the host challenges, the
 *   device signs (connection.ts).
 * - relay: a WebSocket to a relay, in the room named by the host's identity key. the device checks the host's key
 *   and signs in by the end-to-end handshake (core's e2e.ts), so the pipe opens already signed in; every frame
 *   after is sealed, and the relay can't read or change one.
 *
 * frames are a byte stream (FrameDecoder), so the host may send one in pieces.
 */
import { deviceHandshake, type E2eChannel, type E2eReply } from "./e2e.ts"
import { isPublicJwk, type PublicJwk, thumbprint } from "./keys.ts"
import { CLOSE, relayBase } from "./relay-wire.ts"

/** a device's key: its private half (not exportable where the platform allows) and its public half. */
export interface DeviceKey {
  privateKey: CryptoKey
  publicJwk: PublicJwk
}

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
      void inbound.then(() =>
        fail(
          e.code === CLOSE.hostOffline
            ? "The host isn't connected to its relay."
            : e.code === CLOSE.refused
              ? e.reason || "The host turned this device away."
              : e.reason || "The relay connection closed.",
          e.code === CLOSE.refused,
        ),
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
      inbound = inbound.then(() => handle(e.data)).catch((err) => fail((err as Error).message))
    }
  })()
  return pipe
}

/**
 * pair through a relay, for a device that can't reach the host's address: the host's key is checked against the
 * thumbprint in the link (the room's name) before the secret goes, and the secret goes sealed. what the host
 * answers is what /pair answers.
 */
export function relayPair(
  Ws: typeof WebSocket,
  o: { relay: string; room: string; hostId: string; key: DeviceKey; request: Record<string, unknown> },
): Promise<{ hostKey: PublicJwk; answer: Record<string, any> }> {
  return new Promise((resolve, reject) => {
    let ws: WebSocket | null = null
    let settled = false
    const done = (e: Error | null, v?: { hostKey: PublicJwk; answer: Record<string, any> }) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        ws?.close()
      } catch {}
      e ? reject(e) : resolve(v!)
    }
    const timer = setTimeout(() => done(new Error("The host didn't answer through its relay.")), 20_000)
    void (async () => {
      const hs = await deviceHandshake({ hostId: o.hostId, deviceId: "", pairKey: o.key.publicJwk })
      let channel: E2eChannel | null = null
      let hostKey: PublicJwk | null = null
      let inbound = Promise.resolve()
      const s = new Ws(`${relayBase(o.relay)}/connect?room=${encodeURIComponent(o.room)}`)
      ws = s
      s.binaryType = "arraybuffer"
      s.onopen = () => s.send(JSON.stringify(hs.hello))
      s.onerror = () => {}
      // after what came before it: the answer is often followed at once by the close.
      s.onclose = (e) =>
        void inbound.then(() =>
          done(
            new Error(
              e.code === CLOSE.hostOffline
                ? "The host isn't connected to its relay. Is arco running there?"
                : e.reason || "The relay connection closed before the host answered.",
            ),
          ),
        )
      const handle = async (data: unknown) => {
        if (!channel) {
          const reply = JSON.parse(String(data)) as E2eReply
          // the key answering must be the one the link names: otherwise it isn't that host.
          if (!isPublicJwk(reply.hostKey) || (await thumbprint(reply.hostKey)) !== o.room)
            throw new Error("Whoever answered through the relay isn't the host the link names. Nothing was sent.")
          const fin = await hs.finish(reply, reply.hostKey, o.key.privateKey)
          hostKey = reply.hostKey
          channel = fin.channel
          s.send(JSON.stringify(fin.auth))
          s.send(await channel.seal(new TextEncoder().encode(JSON.stringify(o.request))))
          return
        }
        if (!(data instanceof ArrayBuffer)) throw new Error("The host sent something that isn't sealed.")
        const answer = JSON.parse(new TextDecoder().decode(await channel.open(new Uint8Array(data))))
        done(null, { hostKey: hostKey!, answer })
      }
      s.onmessage = (e) => {
        inbound = inbound.then(() => handle(e.data)).catch((err) => done(err as Error))
      }
    })().catch((e) => done(e as Error))
  })
}
