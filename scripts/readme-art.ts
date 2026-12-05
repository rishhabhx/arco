/**
 * The README's picture of arco starting: the wordmark with the pickaxe striking the O, drawn from
 * the pixels the dashboard draws (packages/tui/src/art.ts), the tagline, and the loading bar.
 *   bun scripts/readme-art.ts   →  assets/arco.svg
 *
 * In the terminal a pixel is one cell wide and half a cell tall, so the picture keeps that grid:
 * text sits on whole cell rows, as it does on the start screen.
 */
import path from "node:path"
import { mkdirSync, writeFileSync } from "node:fs"
import { LOCKUP, lockup, TAGLINE } from "../packages/tui/src/art.ts"
import { C } from "../packages/tui/src/theme.ts"

const PX = 12 // one pixel, and one cell's width
const ROW = PX * 2 // one cell's height
const PAD = 32
const STRIKE = { deg: 158, sparks: 2 } // the frame of the swing that hits the O
const FILLED = 0.62 // how far the loading bar is

// The canvas has room for every angle of the swing; rows this frame leaves empty are cropped, two
// at a time so the text stays on whole cell rows.
const frame = lockup(STRIKE.deg, STRIKE.sparks)
const first = frame.findIndex((r) => r.some(Boolean)) & ~1
const last = frame.length - [...frame].reverse().findIndex((r) => r.some(Boolean))
const art = frame.slice(first, last + (last - first) % 2)
const width = LOCKUP.width * PX + PAD * 2
const artRows = art.length / 2
// The art, the tagline, a blank row, the loading line.
const height = (artRows + 3) * ROW + PAD * 2

// Each row's pixels as runs of one colour, one rectangle per run.
const rects: string[] = []
art.forEach((row, y) => {
  let x = 0
  while (x < row.length) {
    const color = row[x]
    let end = x + 1
    while (end < row.length && row[end] === color) end++
    if (color) rects.push(`<rect x="${PAD + x * PX}" y="${PAD + y * PX}" width="${(end - x) * PX}" height="${PX}" fill="${color}"/>`)
    x = end
  }
})

const text = (row: number, col: number, fill: string, s: string, size = 20) =>
  `<text x="${PAD + col * PX}" y="${PAD + row * ROW + ROW * 0.72}" fill="${fill}" font-size="${size}">${s}</text>`
const loading = artRows + 2
const label = "⠋ starting arco"
const barX = PAD + (label.length + 2) * PX
const barW = width - PAD - barX
const barY = PAD + loading * ROW + ROW / 2 - 2

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="arco: ${TAGLINE}">
<rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="14" fill="${C.bg}" stroke="${C.border}"/>
<g shape-rendering="crispEdges">
${rects.join("\n")}
</g>
<g font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, 'DejaVu Sans Mono', monospace">
${text(artRows, 0, C.dim, TAGLINE)}
${text(loading, 0, C.cyan, "⠋")}
${text(loading, 2, C.text, "starting arco")}
</g>
<rect x="${barX}" y="${barY}" width="${barW}" height="4" rx="2" fill="${C.border}"/>
<rect x="${barX}" y="${barY}" width="${Math.round(barW * FILLED)}" height="4" rx="2" fill="${C.accent}"/>
</svg>
`

const out = path.resolve(import.meta.dir, "..", "assets", "arco.svg")
mkdirSync(path.dirname(out), { recursive: true })
writeFileSync(out, svg)
console.log(`wrote ${path.relative(process.cwd(), out)} (${width}×${height}, ${(svg.length / 1024).toFixed(1)} KB)`)
