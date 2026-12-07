/**
 * the files in a zip archive, read from its central directory: stored or deflated entries, which is what release
 * archives hold. no ZIP64 (archives under 4 GiB) and no encryption. read in memory, so no tool is needed to unpack one
 * (Linux has none built in).
 */
import { inflateRawSync } from "node:zlib"

export interface ZipEntry {
  /** its path in the archive, with forward slashes. */
  name: string
  /** its bytes, uncompressed. */
  data(): Buffer
}

const EOCD = 0x06054b50
const CENTRAL = 0x02014b50
const LOCAL = 0x04034b50

export function readZip(buf: Buffer): ZipEntry[] {
  // the end of the central directory: its signature, within the comment's length (up to 64 KiB) of the end.
  let eocd = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65_535); i--) {
    if (buf.readUInt32LE(i) === EOCD) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new Error("not a zip archive")
  const count = buf.readUInt16LE(eocd + 10)
  let at = buf.readUInt32LE(eocd + 16)
  const out: ZipEntry[] = []
  for (let k = 0; k < count; k++) {
    if (at + 46 > buf.length || buf.readUInt32LE(at) !== CENTRAL) throw new Error("damaged zip archive")
    const method = buf.readUInt16LE(at + 10)
    const size = buf.readUInt32LE(at + 20)
    const nameLen = buf.readUInt16LE(at + 28)
    const extraLen = buf.readUInt16LE(at + 30)
    const commentLen = buf.readUInt16LE(at + 32)
    const local = buf.readUInt32LE(at + 42)
    const name = buf.toString("utf8", at + 46, at + 46 + nameLen)
    at += 46 + nameLen + extraLen + commentLen
    out.push({
      name,
      data: () => {
        if (buf.readUInt32LE(local) !== LOCAL) throw new Error(`damaged zip entry ${name}`)
        const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28)
        const raw = buf.subarray(start, start + size)
        if (method === 0) return Buffer.from(raw)
        if (method === 8) return inflateRawSync(raw)
        throw new Error(`zip entry ${name} is compressed in a way arco doesn't read (method ${method})`)
      },
    })
  }
  return out
}
