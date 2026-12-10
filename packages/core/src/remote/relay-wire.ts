/**
 * what a host, a device and the relay agree on (services/relay is the relay, remote/relay.ts the host's side):
 *
 *   WS /host?room=<thumbprint>                     a host's control connection: {t:"challenge",nonce}, then the
 *                                                  host's {t:"register",hostKey,sig}; {t:"open",stream} per device
 *   WS /connect?room=<thumbprint>                  a device, for that host
 *   WS /stream?room=<thumbprint>&stream=<id>       the host joining a device's stream
 *
 * a room is named by the thumbprint of the host's identity key (RFC 7638). on a stream the device sends an
 * e2e.hello (text), the host an e2e.reply, the device an e2e.auth; then both send sealed frames (binary), e2e.ts.
 */
export const RELAY_VERSION = "arco-relay/1"

/** what a host signs to take its room: bound to this relay connection's nonce. */
/** what a host sends on its control connection to keep it open, and the relay's answer. */
export const PING = "ping"
export const PONG = "pong"
/** how often a host pings; two unanswered and it connects again. */
export const PING_MS = 30_000

export const registerText = (room: string, nonce: string) => `${RELAY_VERSION}\nhost\n${room}\n${nonce}`

/** close codes: why a relay connection ended, for the side that reads them. */
export const CLOSE = {
  hostOffline: 4404,
  replaced: 4409,
  refused: 4403,
  tooMany: 4429,
  timeout: 4408,
  tooBig: 4413,
  peerGone: 4410,
} as const

/** a relay's address as given (https://relay.example) to its WebSocket base (wss://relay.example). */
export function relayBase(url: string): string {
  const u = new URL(url)
  if (u.protocol === "https:") u.protocol = "wss:"
  else if (u.protocol === "http:") u.protocol = "ws:"
  else if (u.protocol !== "wss:" && u.protocol !== "ws:") throw new Error(`${url} isn't a relay address (https://…)`)
  return u.toString().replace(/\/+$/, "")
}
