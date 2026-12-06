/**
 * The README's picture: the ARCO CODE wordmark with the pickaxe at rest, as the start screen opens,
 * drawn from the pixels the dashboard draws (packages/tui/src/ui/art.ts).
 *   bun scripts/readme-art.ts   →  assets/arco.svg
 *
 * It keeps the start screen's dark background: the pickaxe's steel would vanish on a light page.
 */
import path from "node:path"
import { mkdirSync, writeFileSync } from "node:fs"
import { LOCKUP, lockup, REST } from "../packages/tui/src/ui/art.ts"
import { C } from "../packages/tui/src/ui/theme.ts"

const PX = 12
const PAD = 28

// The canvas has room for every angle of the swing; rows and columns the resting pickaxe leaves
// empty go.
const frame = lockup(REST, 0)
const first = frame.findIndex((r) => r.some(Boolean))
const last = frame.length - [...frame].reverse().findIndex((r) => r.some(Boolean))
const used = (x: number) => frame.some((r) => r[x])
let left = 0
while (left < LOCKUP.width && !used(left)) left++
let right = LOCKUP.width
while (right > left && !used(right - 1)) right--
const art = frame.slice(first, last).map((r) => r.slice(left, right))
const width = (right - left) * PX + PAD * 2
const height = art.length * PX + PAD * 2

// Each row's pixels as runs of one colour, one rectangle per run.
const rects: string[] = []
art.forEach((row, y) => {
  let x = 0
  while (x < row.length) {
    const color = row[x]
    let end = x + 1
    while (end < row.length && row[end] === color) end++
    if (color)
      rects.push(
        `<rect x="${PAD + x * PX}" y="${PAD + y * PX}" width="${(end - x) * PX}" height="${PX}" fill="${color}"/>`,
      )
    x = end
  }
})

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="arco code">
<rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="14" fill="${C.bg}" stroke="${C.border}"/>
<g shape-rendering="crispEdges">
${rects.join("\n")}
</g>
</svg>
`

const out = path.resolve(import.meta.dir, "..", "assets", "arco.svg")
mkdirSync(path.dirname(out), { recursive: true })
writeFileSync(out, svg)
console.log(`wrote ${path.relative(process.cwd(), out)} (${width}×${height}, ${(svg.length / 1024).toFixed(1)} KB)`)
