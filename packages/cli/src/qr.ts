/** a QR code drawn with half blocks, two modules per character row, dark on the terminal's light. */
import { encode } from "uqr"

export function qrLines(text: string): string[] {
  const { data, size } = encode(text, { ecc: "L", border: 2 })
  const on = (x: number, y: number) => Boolean(data[y]?.[x])
  const lines: string[] = []
  for (let y = 0; y < size; y += 2) {
    let line = ""
    // inverted: a light module is drawn, so the code reads on dark and light terminals alike once its quiet zone is.
    for (let x = 0; x < size; x++) {
      const top = !on(x, y)
      const bottom = y + 1 < size ? !on(x, y + 1) : true
      line += top && bottom ? "█" : top ? "▀" : bottom ? "▄" : " "
    }
    lines.push(line)
  }
  return lines
}
