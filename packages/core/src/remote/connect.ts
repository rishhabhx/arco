/**
 * a client's connection to a remote host: a WebSocket to its listener carrying the same frames as the local socket,
 * signed in by answering the host's challenge with this machine's device key; or, when the listener can't be
 * reached, the same frames through the host's relay, end to end (pipe.ts).
 */
import { ArcoClient, type Wire } from "../client.ts"
import { ArcoError } from "../protocol.ts"
import { deviceKey, findHost, type HostEntry } from "./identity.ts"
import { challengeText, sign } from "./keys.ts"
import { type DeviceKey, relayPipe } from "./pipe.ts"

export const wsUrl = (base: string) => `${base.replace(/^http/, "ws").replace(/\/+$/, "")}/ws`

/** a WebSocket as a wire; bytes that come before a client listens wait for it. */
export function openWebSocket(url: string, timeoutMs = 10_000): Promise<Wire> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url)
    ws.binaryType = "arraybuffer"
    let onData: ((b: Uint8Array) => void) | null = null
    let onEnd: (() => void) | null = null
    let ended = false
    const early: Uint8Array[] = []
    const timer = setTimeout(() => {
      ws.close()
      reject(new ArcoError("host_unreachable", `No answer from ${url}.`))
    }, timeoutMs)
    ws.onmessage = (e) => {
      if (!(e.data instanceof ArrayBuffer)) return
      const b = new Uint8Array(e.data)
      if (onData) onData(b)
      else early.push(b)
    }
    const end = () => {
      if (ended) return
      ended = true
      onEnd?.()
    }
    ws.onclose = end
    ws.onerror = () => {
      clearTimeout(timer)
      reject(new ArcoError("host_unreachable", `Couldn't connect to ${url}.`))
      end()
    }
    ws.onopen = () => {
      clearTimeout(timer)
      resolve({
        write: (b) => {
          if (ws.readyState === WebSocket.OPEN) ws.send(b)
        },
        end: () => ws.close(),
        listen: (d, e) => {
          onData = d
          onEnd = e
          for (const b of early.splice(0)) d(b)
          if (ended) e()
        },
      })
    }
  })
}

/** connect to a host and sign in: the host sends a challenge first, the device signs it. */
export async function signIn(
  wire: Wire,
  host: Pick<HostEntry, "hostId" | "deviceId">,
  timeoutMs = 10_000,
): Promise<ArcoClient> {
  const c = new ArcoClient(wire)
  const challenge = await new Promise<{ nonce: string; hostId: string }>((resolve, reject) => {
    const t = setTimeout(() => reject(new ArcoError("host_unreachable", "The host sent no challenge.")), timeoutMs)
    c.on("auth.challenge", (data) => {
      clearTimeout(t)
      resolve(data)
    })
    c.onClose = () => reject(new ArcoError("host_unreachable", "The host closed the connection."))
  })
  c.onClose = null
  if (challenge.hostId !== host.hostId) {
    c.close()
    throw new ArcoError("host_mismatch", "That address answers as another host than the one paired. Nothing was sent.")
  }
  const { privateKey } = await deviceKey()
  const signature = await sign(privateKey, challengeText(host.hostId, challenge.nonce, host.deviceId))
  await c.request("auth", { deviceId: host.deviceId, signature })
  return c
}

/**
 * through the host's relay: the pipe opens once the host's key checked out and this device signed the handshake, so
 * the client it gives is signed in already.
 */
export function openRelay(host: HostEntry, key: DeviceKey, timeoutMs = 10_000): Promise<Wire> {
  return new Promise((resolve, reject) => {
    const pipe = relayPipe(WebSocket, {
      relay: host.relay!,
      hostId: host.hostId,
      hostKey: host.hostKey!,
      deviceId: host.deviceId,
      key,
    })
    let onData: ((b: Uint8Array) => void) | null = null
    let onEnd: (() => void) | null = null
    let ended = false
    const early: Uint8Array[] = []
    const timer = setTimeout(() => {
      pipe.close()
      reject(new ArcoError("host_unreachable", `No answer from ${host.label} through its relay.`))
    }, timeoutMs)
    pipe.onbytes = (b) => (onData ? onData(b) : early.push(b))
    pipe.onclose = (why) => {
      clearTimeout(timer)
      if (!why.opened)
        reject(
          new ArcoError(
            why.refused ? "unauthorized" : "host_unreachable",
            `${host.label} through its relay: ${why.reason}`,
          ),
        )
      if (ended) return
      ended = true
      onEnd?.()
    }
    pipe.onopen = () => {
      clearTimeout(timer)
      resolve({
        write: (b) => pipe.send(b),
        end: () => {
          pipe.close()
          if (!ended) {
            ended = true
            onEnd?.()
          }
        },
        listen: (d, e) => {
          onData = d
          onEnd = e
          for (const b of early.splice(0)) d(b)
          if (ended) e()
        },
      })
    }
  })
}

const origin = (u: string) => {
  try {
    return new URL(u).origin
  } catch {
    return u
  }
}

/** a paired host: at its address, or through its relay when that doesn't answer (or it was paired on the relay). */
export async function connectRemote(name: string, timeoutMs?: number): Promise<ArcoClient> {
  const host = findHost(name)
  const relayable = Boolean(host.relay && host.hostKey)
  const viaRelay = async () => new ArcoClient(await openRelay(host, await deviceKey(), timeoutMs))
  if (relayable && origin(host.url) === origin(host.relay!)) return viaRelay()
  try {
    return await signIn(await openWebSocket(wsUrl(host.url), timeoutMs), host, timeoutMs)
  } catch (e) {
    if (relayable && e instanceof ArcoError && e.reason === "host_unreachable") return viaRelay()
    throw e
  }
}
