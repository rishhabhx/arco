/**
 * Wire protocol between the arco daemon and its clients (TUI, `arco attach`, CLI, agent hooks).
 *
 * Every frame: u32 big-endian length (of type byte + body), u8 type, body.
 *   type 1 JSON  body = UTF-8 JSON message (request, response, or event)
 *   type 2 DATA  body = u32 channel + raw terminal bytes (PTY output to client, input to daemon)
 *
 * Terminal bytes never go through JSON, so agent TUIs stream without base64 or parse cost.
 *
 * spec/protocol.md is the normative description, and spec/vectors/ its golden vectors; another implementation of
 * the daemon or a client is held to both.
 */

export const FRAME_JSON = 1
export const FRAME_DATA = 2
/** In `hello`'s answer. Raised only by a change that an older client or daemon can't safely ignore. */
export const PROTOCOL_VERSION = 1
const MAX_FRAME = 64 * 1024 * 1024

export type Request = { t: "req"; id: number; method: string; params?: unknown }
export type ErrorBody = { reason: string; message: string; next?: string }
export type Response =
  | { t: "res"; id: number; ok: true; result: unknown }
  | { t: "res"; id: number; ok: false; error: ErrorBody }
export type EventMsg = { t: "evt"; event: string; data: unknown }
export type Message = Request | Response | EventMsg

export type Frame =
  | { type: typeof FRAME_JSON; msg: Message }
  | { type: typeof FRAME_DATA; channel: number; data: Uint8Array }

const encoder = new TextEncoder()
const decoder = new TextDecoder()

export function encodeJson(msg: Message): Uint8Array {
  const body = encoder.encode(JSON.stringify(msg))
  const out = new Uint8Array(5 + body.length)
  const view = new DataView(out.buffer)
  view.setUint32(0, body.length + 1)
  out[4] = FRAME_JSON
  out.set(body, 5)
  return out
}

export function encodeData(channel: number, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(9 + data.length)
  const view = new DataView(out.buffer)
  view.setUint32(0, data.length + 5)
  out[4] = FRAME_DATA
  view.setUint32(5, channel)
  out.set(data, 9)
  return out
}

/** Incremental decoder: push socket chunks, get whole frames back. */
export class FrameDecoder {
  private buf: Uint8Array = new Uint8Array(0)

  push(chunk: Uint8Array): Frame[] {
    if (this.buf.length === 0) this.buf = chunk
    else {
      const merged = new Uint8Array(this.buf.length + chunk.length)
      merged.set(this.buf)
      merged.set(chunk, this.buf.length)
      this.buf = merged
    }
    const frames: Frame[] = []
    let off = 0
    while (this.buf.length - off >= 5) {
      const view = new DataView(this.buf.buffer, this.buf.byteOffset + off)
      const len = view.getUint32(0)
      if (len < 1 || len > MAX_FRAME) throw new Error(`arco protocol: bad frame length ${len}`)
      if (this.buf.length - off < 4 + len) break
      const type = this.buf[off + 4]
      const body = this.buf.subarray(off + 5, off + 4 + len)
      if (type === FRAME_JSON) {
        frames.push({ type: FRAME_JSON, msg: JSON.parse(decoder.decode(body)) as Message })
      } else if (type === FRAME_DATA) {
        const channel = new DataView(body.buffer, body.byteOffset).getUint32(0)
        frames.push({ type: FRAME_DATA, channel, data: body.slice(4) })
      }
      off += 4 + len
    }
    this.buf = off === this.buf.length ? new Uint8Array(0) : this.buf.slice(off)
    return frames
  }
}

export class ArcoError extends Error {
  constructor(
    public reason: string,
    message: string,
    public next?: string,
  ) {
    super(message)
  }
  toBody(): ErrorBody {
    return { reason: this.reason, message: this.message, next: this.next }
  }
}
