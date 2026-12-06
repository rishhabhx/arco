/**
 * the start screen's art: the ARCO CODE wordmark with a pickaxe beside it, drawn as pixels and shown two
 * per terminal cell with half blocks (a cell is about twice as tall as it is wide, so each half is
 * close to square). the pickaxe is drawn from its shape at any angle, so its swing is the same
 * pickaxe turning about its grip.
 */

/** the line under the art. */
export const TAGLINE = "parallel coding agents, one dashboard"

/** a pixel's colour, or null where the background shows. */
export type Pixel = string | null
export type Pixels = Pixel[][]

export const ART = {
  word: "#58a6ff",
  steel: "#d0d7de",
  steelDark: "#8b949e",
  wood: "#b07a4a",
  woodDark: "#7d5332",
  spark: "#f2cc60",
  sparkHot: "#ffffff",
}

// caps on a 7×8 grid with two-pixel strokes, in the shapes of the small wordmark.
const GLYPHS: Record<string, string[]> = {
  A: ["..#####", ".######", "##...##", "##...##", "#######", "#######", "##...##", "##...##"],
  R: ["#######", "#######", "##...##", "##...##", "######.", "##.##..", "##..##.", "##...##"],
  C: ["#######", "#######", "##.....", "##.....", "##.....", "##.....", "#######", "#######"],
  O: ["#######", "#######", "##...##", "##...##", "##...##", "##...##", "#######", "#######"],
  D: ["#####..", "######.", "##...##", "##...##", "##...##", "##...##", "######.", "#####.."],
  E: ["#######", "#######", "##.....", "######.", "######.", "##.....", "#######", "#######"],
}
const WORDS = ["ARCO", "CODE"]
const LETTER_GAP = 2
const WORD_GAP = 6
/** each letter of the wordmark and where it starts. */
const PLACED: { rows: string[]; x: number }[] = []
for (const [i, word] of WORDS.entries()) {
  let x = i === 0 ? 0 : PLACED.at(-1)!.x + 7 + WORD_GAP
  for (const ch of word) {
    PLACED.push({ rows: GLYPHS[ch]!, x })
    x += 7 + LETTER_GAP
  }
}
const WORD_W = PLACED.at(-1)!.x + 7

/** the pickaxe's canvas and grip: room for every angle of the swing. */
const PICK = { w: 18, h: 16, gx: 14.5, gy: 13.5, handle: 10.5, radius: 6.2, thick: 2.8, span: 64 }
const PICK_X = WORD_W + 1
/** the wordmark sits level with the pickaxe's middle; an even row, so cells hold whole letter rows. */
const WORD_Y = 4

/** the lockup's size in pixels; in cells it is as wide and half as tall. */
export const LOCKUP = { width: PICK_X + PICK.w, height: PICK.h }

/** the pickaxe at rest, leaning toward the wordmark. 90 is upright; larger angles lean left. */
export const REST = 135

function pickaxe(deg: number): { pixels: Pixels; point: { x: number; y: number } } {
  const a = (deg * Math.PI) / 180
  const dx = Math.cos(a)
  const dy = -Math.sin(a) // rows grow downward
  const tip = { x: PICK.gx + dx * PICK.handle, y: PICK.gy + dy * PICK.handle }
  // the head is a crescent across the handle's top, its curve centred back along the handle.
  const c = { x: tip.x - dx * (PICK.radius - 1.4), y: tip.y - dy * (PICK.radius - 1.4) }
  const span = (PICK.span * Math.PI) / 180
  const S = 5 // samples per pixel side
  const pixels: Pixels = []
  for (let y = 0; y < PICK.h; y++) {
    const row: Pixel[] = []
    for (let x = 0; x < PICK.w; x++) {
      let head = 0
      let inner = 0
      let wood = 0
      let shade = 0
      for (let sy = 0; sy < S; sy++)
        for (let sx = 0; sx < S; sx++) {
          const px = x + (sx + 0.5) / S
          const py = y + (sy + 0.5) / S
          const vx = px - c.x
          const vy = py - c.y
          const r = Math.hypot(vx, vy)
          const t = Math.abs(Math.atan2(vx * dy - vy * dx, vx * dx + vy * dy)) / span
          const thick = PICK.thick * (1 - t * t * 0.8) // tapers to the points
          if (t <= 1 && Math.abs(r - PICK.radius) <= thick / 2) {
            head++
            if (r < PICK.radius - thick / 6) inner++
          }
          const ux = px - PICK.gx
          const uy = py - PICK.gy
          const along = ux * dx + uy * dy
          const across = ux * -dy + uy * dx
          if (along >= -0.8 && along <= PICK.handle && Math.abs(across) <= 0.9) {
            wood++
            if (across > 0.1) shade++
          }
        }
      const n = S * S
      if (head / n > 0.42) row.push(inner > head / 2 ? ART.steelDark : ART.steel)
      else if (wood / n > 0.42) row.push(shade > wood / 2 ? ART.woodDark : ART.wood)
      else row.push(null)
    }
    pixels.push(row)
  }
  // the point that strikes: the head's lower end.
  const ends = [-span, span].map((s) => {
    const ca = Math.atan2(dy, dx) + s
    return { x: c.x + PICK.radius * Math.cos(ca), y: c.y + PICK.radius * Math.sin(ca) }
  })
  const point = ends[0]!.y > ends[1]!.y ? ends[0]! : ends[1]!
  return { pixels, point }
}

/** the pickaxe alone at `deg`, on its own canvas (the notification icon is drawn from it). */
export function pickaxePixels(deg = REST): Pixels {
  return pickaxe(deg).pixels
}

// sparks thrown up and back from the point, across the letter it strikes: a burst, then what's left.
const SPARKS: [number, number, string][][] = [
  [],
  [
    [-5, -6, ART.spark],
    [-7, -3, ART.spark],
    [-9, -7, ART.steel],
    [-3, -8, ART.spark],
    [-8, -1, ART.spark],
  ],
  [
    [-2, -1, ART.sparkHot],
    [-3, -3, ART.spark],
    [-5, -2, ART.sparkHot],
    [-4, -5, ART.spark],
    [-6, -4, ART.spark],
    [-2, -6, ART.spark],
    [-7, -1, ART.spark],
  ],
]
const frames = new Map<string, Pixels>()

/** the wordmark and the pickaxe at `deg`, with sparks at `sparks` (0 none, 1 fading, 2 burst). */
export function lockup(deg: number, sparks = 0): Pixels {
  const key = `${deg}:${sparks}`
  const cached = frames.get(key)
  if (cached) return cached
  const out: Pixels = Array.from({ length: LOCKUP.height }, () => Array<Pixel>(LOCKUP.width).fill(null))
  for (const letter of PLACED) {
    letter.rows.forEach((row, y) => {
      ;[...row].forEach((ch, x) => {
        if (ch === "#") out[WORD_Y + y]![letter.x + x] = ART.word
      })
    })
  }
  const pick = pickaxe(deg)
  pick.pixels.forEach((row, y) => {
    row.forEach((p, x) => {
      if (p) out[y]![PICK_X + x] = p
    })
  })
  for (const [ox, oy, color] of SPARKS[sparks] ?? []) {
    const x = Math.round(pick.point.x + ox)
    const y = Math.round(pick.point.y + oy)
    // over the letters, never over the pickaxe.
    if (y >= 0 && y < LOCKUP.height && PICK_X + x >= 0 && !pick.pixels[y]?.[x]) out[y]![PICK_X + x] = color
  }
  frames.set(key, out)
  return out
}

/** one swing: wind up, strike toward the wordmark (sparks), recover. played SWINGS times on Enter. */
const SWING: { deg: number; ms: number; sparks?: number }[] = [
  { deg: 135, ms: 70 },
  { deg: 118, ms: 60 },
  { deg: 100, ms: 120 },
  { deg: 125, ms: 35 },
  { deg: 145, ms: 35 },
  { deg: 158, ms: 130, sparks: 2 },
  { deg: 152, ms: 80, sparks: 1 },
  { deg: 140, ms: 70 },
]
const SWINGS = 2
const ONE_SWING_MS = SWING.reduce((n, f) => n + f.ms, 0)
/** how long the swing on Enter lasts. */
export const SWING_MS = ONE_SWING_MS * SWINGS

/** the pickaxe's pose `ms` into the swing (at rest once it's over). */
export function swingAt(ms: number): { deg: number; sparks: number } {
  if (ms >= SWING_MS) return { deg: REST, sparks: 0 }
  let t = ms % ONE_SWING_MS
  for (const f of SWING) {
    if (t < f.ms) return { deg: f.deg, sparks: f.sparks ?? 0 }
    t -= f.ms
  }
  return { deg: REST, sparks: 0 }
}

/** a run of cells that share colours, ready to print. */
export interface Run {
  text: string
  fg?: string
  bg?: string
}

/** pixels to rows of half-block runs: each cell shows the pixel above in fg and the one below in bg. */
export function toRuns(p: Pixels): Run[][] {
  const rows: Run[][] = []
  for (let y = 0; y < p.length; y += 2) {
    const runs: Run[] = []
    const width = Math.max(p[y]!.length, p[y + 1]?.length ?? 0)
    for (let x = 0; x < width; x++) {
      const top = p[y]![x] ?? null
      const bottom = p[y + 1]?.[x] ?? null
      const cell: Run =
        top && bottom
          ? top === bottom
            ? { text: "█", fg: top }
            : { text: "▀", fg: top, bg: bottom }
          : top
            ? { text: "▀", fg: top }
            : bottom
              ? { text: "▄", fg: bottom }
              : { text: " " }
      const last = runs[runs.length - 1]
      if (last && last.fg === cell.fg && last.bg === cell.bg) last.text += cell.text
      else runs.push(cell)
    }
    rows.push(runs)
  }
  return rows
}

const rowsCache = new Map<string, Run[][]>()

/** the lockup at a pose as printable rows; the same pose gives the same array. */
export function lockupRows(pose: { deg: number; sparks: number }): Run[][] {
  const key = `${pose.deg}:${pose.sparks}`
  let rows = rowsCache.get(key)
  if (!rows) rowsCache.set(key, (rows = toRuns(lockup(pose.deg, pose.sparks))))
  return rows
}
