// the TypeScript implementation against spec/: the generated files are current, and the frame decoder and
// encoders agree with every vector.
import path from "node:path"
import { readFileSync } from "node:fs"
import { expect, test } from "bun:test"
import { specFiles } from "../../../scripts/spec-vectors.ts"
import { encodeData, encodeJson, FRAME_DATA, FrameDecoder, type Frame } from "../src/protocol.ts"

const root = path.resolve(import.meta.dir, "../../..")
const read = (file: string) => JSON.parse(readFileSync(path.join(root, file), "utf8"))
const unhex = (h: string) => new Uint8Array(Buffer.from(h, "hex"))
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex")
/** a decoded frame as the vectors write it. */
const plain = (f: Frame) => (f.type === FRAME_DATA ? { channel: f.channel, data: hex(f.data) } : { message: f.msg })

test("spec/ is what scripts/spec-vectors.ts makes of the code (run it after changing the protocol)", async () => {
  for (const [file, text] of Object.entries(await specFiles()))
    expect(readFileSync(path.join(root, file), "utf8").replaceAll("\r\n", "\n")).toBe(text)
})

test("JSON and DATA frames decode to their vectors and encode back to the same bytes", () => {
  const v = read("spec/vectors/frames.json")
  for (const j of v.json) {
    expect(new FrameDecoder().push(unhex(j.bytes)).map(plain)).toEqual([{ message: j.message }])
    expect(hex(encodeJson(j.message))).toBe(j.bytes)
  }
  for (const d of v.data) {
    expect(new FrameDecoder().push(unhex(d.bytes)).map(plain)).toEqual([{ channel: d.channel, data: d.data }])
    expect(hex(encodeData(d.channel, unhex(d.data)))).toBe(d.bytes)
  }
})

test("streams decode the same however the bytes arrive, skipping unknown frame types", () => {
  for (const s of read("spec/vectors/frames.json").streams) {
    const decoder = new FrameDecoder()
    const got = s.chunks.flatMap((c: string) => decoder.push(unhex(c)).map(plain))
    expect({ name: s.name, frames: got }).toEqual({ name: s.name, frames: s.frames })
  }
})

test("invalid frames are refused", () => {
  for (const bad of read("spec/vectors/frames.json").invalid)
    expect(() => new FrameDecoder().push(unhex(bad.bytes)), bad.name).toThrow()
})
