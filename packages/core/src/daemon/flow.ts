/**
 * flow control for connections that can't keep up (a phone on a slow network): the daemon never holds more than
 * about a megabyte for one, and never slows the others for it. while it's behind, its terminals skip output and
 * get the screen as it is once it has caught up, and its sessions' updates wait with only the latest of each kept.
 * responses and other events always go.
 */
import { encodeData, encodeJson, type Message } from "../protocol.ts"
import { type Channel, type Conn, enc } from "./shared.ts"

/** above this many unsent bytes a connection is behind; below the lower mark it has caught up. */
export const HIGH_WATER = 1024 * 1024
export const LOW_WATER = 256 * 1024

const buffered = (conn: Conn) => conn.socket.buffered?.() ?? 0

function checkBehind(conn: Conn) {
  if (conn.behind || buffered(conn) <= HIGH_WATER) return
  conn.behind = true
  // the socket's drain says when it caught up; this covers one that doesn't (and stops with the connection).
  const t = setInterval(() => {
    if (conn.socket.destroyed || !conn.behind) clearInterval(t)
    else onDrain(conn)
  }, 200)
  t.unref?.()
}

/** a message to a connection: an update of a session waits (the latest kept) while it's behind. */
export function sendMessage(conn: Conn, msg: Message) {
  if (conn.socket.destroyed) return
  checkBehind(conn)
  if (conn.behind && msg.t === "evt" && msg.event === "session.updated") {
    const id = (msg.data as { id?: string } | null)?.id
    if (id) {
      conn.held.set(id, msg)
      return
    }
  }
  conn.socket.write(encodeJson(msg))
}

/** a terminal's output to one channel: skipped while its connection is behind. */
export function sendOutput(ch: Channel, data: Uint8Array) {
  const conn = ch.conn
  if (conn.socket.destroyed) return
  checkBehind(conn)
  if (conn.behind) {
    ch.stale = true
    return
  }
  conn.socket.write(encodeData(ch.id, data))
}

/** the connection sent on what it held: once it's under the low mark, it gets what waited and fresh screens. */
export function onDrain(conn: Conn) {
  if (!conn.behind || buffered(conn) > LOW_WATER) return
  conn.behind = false
  const held = [...conn.held.values()]
  conn.held.clear()
  for (const m of held) conn.socket.write(encodeJson(m))
  for (const ch of conn.channels.values()) if (ch.stale) void repaint(ch)
}

/** the screen as it is now, in place of the output skipped; output meanwhile follows it. */
async function repaint(ch: Channel) {
  ch.stale = false
  if (ch.pending) return
  ch.pending = []
  const snap = await ch.rt.mirror.snapshot()
  const conn = ch.conn
  if (!conn.socket.destroyed && conn.channels.get(ch.id) === ch) {
    conn.socket.write(encodeData(ch.id, enc.encode("\x1b[0m\x1b[H\x1b[2J" + snap)))
    for (const chunk of ch.pending) conn.socket.write(encodeData(ch.id, chunk))
  }
  ch.pending = null
}
