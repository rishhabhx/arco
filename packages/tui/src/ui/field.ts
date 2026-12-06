/**
 * a field of pixels that keeps shuffling, behind the arco code screen Esc opens on the home tabs: dim pixels blink
 * on and fade, packets of light fall down their columns leaving a trail, a scanline sweeps down, and now and then a
 * band of rows slides sideways like a glitch. each step advances it by one frame; `pixels` gives it to draw (two
 * pixels to a cell, ui/art.ts toRuns).
 */
import type { Pixels } from "./art.ts"

/** dim to bright, the field's own tint; the accents are what falls and sparkles. */
export const FIELD_COLORS = ["#0f1b2b", "#132842", "#17355a", "#1f4b7a", "#2b6cb0"]
const ACCENTS = ["#58a6ff", "#39c5cf", "#3fb950"]

/** a packet of light falling down a column. */
interface Drop {
  x: number
  y: number
  speed: number
  color: string
}

export interface Field {
  w: number
  h: number
  /** each pixel's brightness, 0 (off) to FIELD_COLORS.length; accents are kept apart. */
  level: Uint8Array
  /** a pixel lit by an accent (a drop's trail, a sparkle), or null. */
  accent: (string | null)[]
  drops: Drop[]
  /** the scanline's row. */
  scan: number
  frame: number
}

/** a random number in [0, 1): Math.random, or a seeded one for tests. */
export type Rng = () => number

/** a small seeded generator (mulberry32), so a field can be replayed. */
export function seeded(seed: number): Rng {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export function createField(w: number, h: number): Field {
  const n = Math.max(0, w * h)
  return { w, h, level: new Uint8Array(n), accent: new Array(n).fill(null), drops: [], scan: 0, frame: 0 }
}

/** how many pixels blink on each frame, and how many drops fall at once: in proportion to the field. */
const BLINK = 0.012
const DROPS_PER_COLUMN = 1 / 14

/** one frame: blink, fade, fall, sweep, and sometimes slide a band. */
export function stepField(f: Field, rng: Rng = Math.random): Field {
  const { w, h } = f
  if (!w || !h) return f
  const top = FIELD_COLORS.length
  // fade: every lit pixel dims a step now and then; accents burn out.
  for (let i = 0; i < f.level.length; i++) {
    if (f.level[i]! > 0 && rng() < 0.18) f.level[i]!--
    if (f.accent[i] && rng() < 0.22) f.accent[i] = null
  }
  // blink: new pixels light up, most of them dim; a few sparkle.
  const blinks = Math.max(1, Math.round(w * h * BLINK))
  for (let k = 0; k < blinks; k++) {
    const i = Math.floor(rng() * w * h)
    const r = rng()
    f.level[i] = r < 0.6 ? 1 : r < 0.88 ? 2 : r < 0.97 ? 3 : top
    if (rng() < 0.015) f.accent[i] = ACCENTS[Math.floor(rng() * ACCENTS.length)]!
  }
  // drops: fall, leaving a trail; new ones start at the top.
  const want = Math.max(1, Math.round(w * DROPS_PER_COLUMN))
  while (f.drops.length < want)
    f.drops.push({
      x: Math.floor(rng() * w),
      y: -Math.floor(rng() * h),
      speed: 0.5 + rng() * 1.2,
      color: ACCENTS[Math.floor(rng() * ACCENTS.length)]!,
    })
  for (const d of f.drops) {
    const from = Math.floor(d.y)
    d.y += d.speed
    for (let y = Math.max(0, from); y <= Math.min(h - 1, Math.floor(d.y)); y++) {
      const i = y * w + d.x
      f.accent[i] = d.color
      f.level[i] = top
    }
  }
  f.drops = f.drops.filter((d) => d.y < h + 2)
  // the scanline: the row it's on glows one step brighter.
  f.scan = (f.scan + 1) % (h + 12)
  if (f.scan < h) for (let x = 0; x < w; x++) f.level[f.scan * w + x] = Math.min(top, f.level[f.scan * w + x]! + 1)
  // a glitch: a band of rows slides sideways, wrapping round.
  if (rng() < 0.08) shuffleBand(f, rng)
  f.frame++
  return f
}

/** slides a band of 1-6 rows sideways by 2-10 pixels, wrapping. */
export function shuffleBand(f: Field, rng: Rng = Math.random): { y: number; rows: number; by: number } {
  const rows = 1 + Math.floor(rng() * 6)
  const y = Math.floor(rng() * Math.max(1, f.h - rows))
  const by = (2 + Math.floor(rng() * 9)) * (rng() < 0.5 ? -1 : 1)
  for (let r = y; r < Math.min(f.h, y + rows); r++) {
    const start = r * f.w
    const lv = f.level.slice(start, start + f.w)
    const ac = f.accent.slice(start, start + f.w)
    for (let x = 0; x < f.w; x++) {
      const from = (((x - by) % f.w) + f.w) % f.w
      f.level[start + x] = lv[from]!
      f.accent[start + x] = ac[from]!
    }
  }
  return { y, rows, by }
}

/** the field as pixels to draw: off is the background (null). */
export function fieldPixels(f: Field): Pixels {
  const out: Pixels = []
  for (let y = 0; y < f.h; y++) {
    const row = new Array(f.w)
    for (let x = 0; x < f.w; x++) {
      const i = y * f.w + x
      const lv = f.level[i]!
      row[x] = f.accent[i] ?? (lv ? FIELD_COLORS[lv - 1]! : null)
    }
    out.push(row)
  }
  return out
}
