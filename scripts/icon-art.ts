/**
 * arco's icon, for desktop notifications: the dashboard's pickaxe at rest on its dark background,
 * drawn from the same pixels (packages/tui/src/ui/art.ts).
 *   bun scripts/icon-art.ts   →  assets/arco-icon.png, and packages/core/src/platform/icon.ts (the same
 *                                bytes, built into arco, which writes them out for the system)
 */
import path from "node:path"
import { deflateSync } from "node:zlib"
import { writeFileSync } from "node:fs"
import { pickaxePixels } from "../packages/tui/src/ui/art.ts"
import { C } from "../packages/tui/src/ui/theme.ts"

const SIZE = 128
const PAD = 14
const RADIUS = 24

// The pickaxe without the empty rows and columns around it.
const all = pickaxePixels()
const rows = all.map((_, y) => y).filter((y) => all[y]!.some(Boolean))
const cols = all[0]!.map((_, x) => x).filter((x) => all.some((r) => r[x]))
const top = rows[0]!
const left = cols[0]!
const w = cols.at(-1)! - left + 1
const h = rows.at(-1)! - top + 1
const px = Math.floor((SIZE - PAD * 2) / Math.max(w, h))
const ox = Math.floor((SIZE - w * px) / 2)
const oy = Math.floor((SIZE - h * px) / 2)

const rgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16))
const bg = rgb(C.bg)

/** Inside the rounded square the background shows; outside it, nothing. */
function inSquare(x: number, y: number) {
  const cx = Math.min(Math.max(x + 0.5, RADIUS), SIZE - RADIUS)
  const cy = Math.min(Math.max(y + 0.5, RADIUS), SIZE - RADIUS)
  return Math.hypot(x + 0.5 - cx, y + 0.5 - cy) <= RADIUS
}

// RGBA rows, each led by filter type 0.
const raw = Buffer.alloc(SIZE * (SIZE * 4 + 1))
for (let y = 0; y < SIZE; y++) {
  const row = y * (SIZE * 4 + 1)
  for (let x = 0; x < SIZE; x++) {
    const at = row + 1 + x * 4
    if (!inSquare(x, y)) continue
    const cx = Math.floor((x - ox) / px)
    const cy = Math.floor((y - oy) / px)
    const p = x >= ox && y >= oy && cx < w && cy < h ? all[top + cy]![left + cx] : null
    const [r, g, b] = p ? rgb(p) : bg
    raw.set([r!, g!, b!, 255], at)
  }
}

const CRC = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})
function crc32(buf: Buffer) {
  let c = 0xffffffff
  for (const b of buf) c = CRC[(c ^ b) & 0xff]! ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}
function chunk(type: string, data: Buffer) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, "ascii"), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([len, body, crc])
}
const ihdr = Buffer.alloc(13)
ihdr.writeUInt32BE(SIZE, 0)
ihdr.writeUInt32BE(SIZE, 4)
ihdr.set([8, 6, 0, 0, 0], 8) // 8 bits, RGBA, deflate, no filter set, not interlaced
const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk("IHDR", ihdr),
  chunk("IDAT", deflateSync(raw, { level: 9 })),
  chunk("IEND", Buffer.alloc(0)),
])

const root = path.resolve(import.meta.dir, "..")
writeFileSync(path.join(root, "assets", "arco-icon.png"), png)
writeFileSync(
  path.join(root, "packages", "core", "src", "platform", "icon.ts"),
  `/** arco's icon (assets/arco-icon.png), for desktop notifications. Written by scripts/icon-art.ts. */\nexport const ICON_PNG = "${png.toString("base64")}"\n`,
)
console.log(`wrote assets/arco-icon.png (${SIZE}×${SIZE}, ${png.length} bytes) and packages/core/src/platform/icon.ts`)
