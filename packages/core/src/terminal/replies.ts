/**
 * the daemon is each session's terminal: it answers what agents ask the terminal (pty.ts). its
 * screen mirror answers the standard reports, and colour queries are answered here with the user's
 * terminal colours, as the dashboard (or an attached terminal) reported them.
 *
 * clients that show a session in a real terminal must not forward that terminal's own answers to
 * the same questions, or the agent gets two and reads the second as typing. `ReplyFilter` removes
 * exactly the kinds of replies the daemon gives and keeps everything else.
 */

/** the user's terminal colours as "#rrggbb", null where unknown. */
export interface TerminalColors {
  palette: (string | null)[]
  foreground: string | null
  background: string | null
}

const HEX = /^#[0-9a-f]{6}$/

/** "#rgb", "#rrggbb" or an X11 "rgb:r/g/b" spec (1–4 hex digits per channel) as "#rrggbb". */
export function normalizeColor(spec: unknown): string | null {
  if (typeof spec !== "string") return null
  const s = spec.trim().toLowerCase()
  if (HEX.test(s)) return s
  if (/^#[0-9a-f]{3}$/.test(s)) return "#" + [...s.slice(1)].map((c) => c + c).join("")
  const m = /^rgb:([0-9a-f]{1,4})\/([0-9a-f]{1,4})\/([0-9a-f]{1,4})$/.exec(s)
  if (!m) return null
  const scale = (c: string) =>
    Math.round((parseInt(c, 16) / (16 ** c.length - 1)) * 255)
      .toString(16)
      .padStart(2, "0")
  return "#" + scale(m[1]!) + scale(m[2]!) + scale(m[3]!)
}

/** known colours from an untrusted report; null when it names none. */
export function parseColors(p: any): TerminalColors | null {
  const palette = Array.isArray(p?.palette) ? p.palette.slice(0, 256).map(normalizeColor) : []
  const colors = { palette, foreground: normalizeColor(p?.foreground), background: normalizeColor(p?.background) }
  return colors.foreground || colors.background || palette.some(Boolean) ? colors : null
}

/** `next` over `prev`: what a report says replaces what was known, the rest stays. */
export function mergeColors(prev: TerminalColors | null, next: TerminalColors): TerminalColors {
  const palette = [...(prev?.palette ?? [])]
  next.palette.forEach((c, i) => {
    if (c) palette[i] = c
  })
  return {
    palette,
    foreground: next.foreground ?? prev?.foreground ?? null,
    background: next.background ?? prev?.background ?? null,
  }
}

/** whether a chunk has an OSC start (ESC ]) or ends in an ESC that may begin one. */
function mayHoldOsc(b: Uint8Array): boolean {
  for (let i = b.indexOf(0x1b); i >= 0; i = b.indexOf(0x1b, i + 1))
    if (i === b.length - 1 || b[i + 1] === 0x5d) return true
  return false
}

/** "#rrggbb" as xterm reports it: rgb:rrrr/gggg/bbbb. */
const xtermSpec = (hex: string) =>
  `rgb:${hex.slice(1, 3).repeat(2)}/${hex.slice(3, 5).repeat(2)}/${hex.slice(5, 7).repeat(2)}`

/**
 * colour queries in a session's output (OSC 4 palette entries, OSC 10/11 default text and
 * background), answered with the known colours. unknown colours get no answer, as from a terminal
 * that doesn't report them. a query split across chunks is answered when it completes.
 */
export class ColorQueries {
  private carry = ""

  answer(chunk: Uint8Array, colors: TerminalColors | null): string {
    if (!this.carry && !mayHoldOsc(chunk)) return ""
    const text = this.carry + Buffer.from(chunk).toString("latin1")
    this.carry = ""
    if (text.endsWith("\x1b")) this.carry = "\x1b"
    if (!text.includes("\x1b]")) return ""
    let replies = ""
    const re = /\x1b\](\d+);([^\x07\x1b]*)(\x07|\x1b\\)/g
    let m: RegExpExecArray | null
    let end = 0
    while ((m = re.exec(text))) {
      end = re.lastIndex
      if (colors) replies += this.reply(Number(m[1]), m[2]!.split(";"), m[3]!, colors)
    }
    // an OSC still open at the end of the chunk may be a query that continues in the next one.
    const open = text.lastIndexOf("\x1b]")
    if (open >= end && text.length - open < 512) this.carry = text.slice(open)
    return replies
  }

  private reply(code: number, params: string[], st: string, colors: TerminalColors): string {
    let out = ""
    if (code === 4) {
      for (let i = 0; i + 1 < params.length; i += 2) {
        const index = Number(params[i])
        const hex = params[i + 1] === "?" && Number.isInteger(index) ? colors.palette[index] : null
        if (hex) out += `\x1b]4;${index};${xtermSpec(hex)}${st}`
      }
    } else if (code === 10 || code === 11) {
      // OSC 10;?;? asks for 10 and then 11.
      params.forEach((p, i) => {
        const which = code + i
        const hex = p === "?" ? (which === 10 ? colors.foreground : which === 11 ? colors.background : null) : null
        if (hex) out += `\x1b]${which};${xtermSpec(hex)}${st}`
      })
    }
    return out
  }
}

/**
 * replies the daemon gives for a session, as a terminal sends them back:
 * device attributes (DA1, DA2), status (DSR), mode reports (DECRPM), setting reports (DECRQSS),
 * extended cursor position (DECXCPR) and colour reports (OSC 4/10/11).
 */
const ALWAYS =
  /\x1b\[\?[\d;]*c|\x1b\[>[\d;]*c|\x1b\[[03]n|\x1b\[\??\d+;\d+\$y|\x1bP[01]\$r[^\x1b]*\x1b\\|\x1b\[\?\d+;\d+(?:;\d+)?R|\x1b\](?:4;\d+|1[01]);(?:rgb:[0-9a-fA-F/]+|#[0-9a-fA-F]+)(?:\x07|\x1b\\)/g
/** a cursor position report, which looks like Shift/Ctrl/Alt+F3 in some keyboards' encoding. */
const CPR = /\x1b\[\d+;\d+R/

export class ReplyFilter {
  private cprAsked = 0
  private cprAt = 0

  /** watch the session's output: a cursor position request makes the next report a reply. */
  noteOutput(data: Uint8Array | string) {
    const s = typeof data === "string" ? data : Buffer.from(data).toString("latin1")
    const asks = s.split("\x1b[6n").length - 1
    if (asks) {
      this.cprAsked = Math.min(this.cprAsked + asks, 8)
      this.cprAt = Date.now()
    }
  }

  /** input without the replies the daemon gives, and the colours any colour reports in it carried. */
  filter(data: Uint8Array): { data: Uint8Array; colors: TerminalColors | null } {
    if (!data.includes(0x1b)) return { data, colors: null }
    let text = Buffer.from(data).toString("latin1")
    let colors: TerminalColors | null = null
    text = text.replace(ALWAYS, (seq) => {
      const report = /^\x1b\](4;(\d+)|1[01]);(.+?)(?:\x07|\x1b\\)$/.exec(seq)
      if (report) {
        const hex = normalizeColor(report[3])
        if (hex) {
          colors ??= { palette: [], foreground: null, background: null }
          if (report[2] !== undefined) colors.palette[Number(report[2])] = hex
          else if (seq.startsWith("\x1b]10")) colors.foreground = hex
          else colors.background = hex
        }
      }
      return ""
    })
    if (this.cprAsked && Date.now() - this.cprAt > 5000) this.cprAsked = 0
    while (this.cprAsked > 0 && CPR.test(text)) {
      text = text.replace(CPR, "")
      this.cprAsked--
    }
    return { data: Buffer.from(text, "latin1"), colors }
  }
}

/**
 * for sessions whose terminal queries the daemon can't answer (Bun's Windows console), every
 * attached terminal answers them itself. only the answers of the terminal that owns the session go
 * through; another's would reach the agent as a second reply, read as typing. input that is only
 * answers is not typing, so it doesn't make a terminal the owner.
 */
export class ReplyGate {
  private filters = new Map<number, ReplyFilter>()

  /** a terminal attached: it starts watching for cursor position requests from now on. */
  add(channel: number) {
    if (!this.filters.has(channel)) this.filters.set(channel, new ReplyFilter())
  }

  drop(channel: number) {
    this.filters.delete(channel)
  }

  noteOutput(data: Uint8Array | string) {
    for (const f of this.filters.values()) f.noteOutput(data)
  }

  /**
   * what of a terminal's input goes to the agent, and whether any of it was typing. `owner` is the
   * terminal that owns the session (null: none does, so this one answers).
   */
  input(channel: number, data: Uint8Array, owner: number | null): { data: Uint8Array; typed: boolean } {
    this.add(channel)
    const typed = this.filters.get(channel)!.filter(data).data
    const answers = owner === null || owner === channel
    return { data: answers ? data : typed, typed: typed.length > 0 }
  }
}
