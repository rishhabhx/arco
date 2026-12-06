/**
 * The embedded terminal is its own emulator, with its own built-in palette. To draw an agent the way
 * the user's terminal would, it is given the outer terminal's colours: the ANSI palette (OSC 4) and
 * the default text and background colours (OSC 10/11). Truecolor output needs nothing: it is drawn
 * as sent.
 */
import type { TerminalColors } from "@opentui/core"

/** "#rgb" or "#rrggbb" as an X11 color spec ("rgb:rr/gg/bb"), or null for anything else. */
export function oscColor(hex: string | null | undefined): string | null {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex?.trim() ?? "")
  if (!m) return null
  const h = m[1]!.length === 3 ? [...m[1]!].map((c) => c + c).join("") : m[1]!
  return `rgb:${h.slice(0, 2)}/${h.slice(2, 4)}/${h.slice(4, 6)}`.toLowerCase()
}

/** Escape sequences that set an emulator's palette and default colours to these. */
export function paletteSequences(
  c: Pick<TerminalColors, "palette" | "defaultForeground" | "defaultBackground">,
): string {
  let out = ""
  c.palette.forEach((hex, i) => {
    const spec = oscColor(hex)
    if (spec) out += `\x1b]4;${i};${spec}\x1b\\`
  })
  const fg = oscColor(c.defaultForeground)
  const bg = oscColor(c.defaultBackground)
  if (fg) out += `\x1b]10;${fg}\x1b\\`
  if (bg) out += `\x1b]11;${bg}\x1b\\`
  return out
}
