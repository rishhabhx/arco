/**
 * The lines of an agent's record file (JSONL), read a piece at a time. Records reach hundreds of
 * megabytes, mostly tool output; read whole, one cold pass held the file, its text and its lines
 * at once. Here only one piece and the line being gathered are in memory, and a line (or a
 * character) that a piece cuts in two is joined before it's decoded.
 */
import { closeSync, openSync, readSync } from "node:fs"

const PIECE = 1 << 20
let shared: Buffer | null = null

/**
 * Calls onLine with each whole line from byte `from` up to `size`, with the byte it starts at.
 * `end` is just past the last whole line: a line still being written is read again whole next
 * time. With `budget`, stops at the first line end after that many bytes (`more`: there's more).
 */
export function readLines(
  file: string,
  from: number,
  size: number,
  onLine: (line: string, at: number) => void,
  budget = Number.POSITIVE_INFINITY,
): { end: number; more: boolean } {
  if (size <= from) return { end: from, more: false }
  // Reused: a call reads synchronously from start to end, so no other read shares it meanwhile.
  const buf = (shared ??= Buffer.allocUnsafe(PIECE))
  let lineStart = from
  let pos = from
  // A line longer than a piece, gathered (copies: the piece is reused).
  let held: Buffer[] = []
  const fd = openSync(file, "r")
  try {
    while (pos < size) {
      const n = readSync(fd, buf, 0, Math.min(PIECE, size - pos), pos)
      if (n <= 0) break
      let a = 0
      for (;;) {
        const nl = buf.indexOf(10, a)
        if (nl === -1 || nl >= n) break
        let line: string
        if (held.length) {
          held.push(buf.subarray(a, nl))
          line = Buffer.concat(held).toString("utf8")
          held = []
        } else line = buf.toString("utf8", a, nl)
        onLine(line, lineStart)
        lineStart = pos + nl + 1
        a = nl + 1
      }
      if (a < n) held.push(Buffer.from(buf.subarray(a, n)))
      pos += n
      if (pos < size && pos - from >= budget && lineStart > from) return { end: lineStart, more: true }
    }
  } finally {
    closeSync(fd)
  }
  return { end: lineStart, more: false }
}
