import { expect, test } from "bun:test"
import { qrLines } from "../src/qr.ts"

test("a pairing link draws as a square QR code, two module rows per line", () => {
  const lines = qrLines("http://100.64.0.1:27190/#pair=abcdefghijklmnopqrstuvwxyz012345&host=h_abcdefghijklmnop")
  const width = [...lines[0]!].length
  expect(lines.every((l) => [...l].length === width)).toBe(true)
  expect(lines.length).toBe(Math.ceil(width / 2))
  // the quiet zone is light all round.
  expect(lines[0]).toBe("█".repeat(width))
  expect(lines.some((l) => /[ ▀▄]/.test(l))).toBe(true)
})
