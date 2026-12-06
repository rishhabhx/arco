/**
 * The daemon as the session's terminal: colour queries answered with the user's colours, the
 * replies clients leave out, whose replies go through when the daemon can't answer (only the
 * owning terminal's), and (on Windows) how ConPTY processes get their command line and environment.
 */
import { expect, test } from "bun:test"
import {
  ColorQueries,
  mergeColors,
  normalizeColor,
  parseColors,
  ReplyFilter,
  ReplyGate,
  type TerminalColors,
} from "../src/terminal/replies.ts"
import { environmentBlock, quoteArg } from "../src/terminal/conpty.ts"
import { cleanInheritedEnv } from "../src/platform/paths.ts"

const enc = (s: string) => Buffer.from(s, "latin1")
const dec = (b: Uint8Array) => Buffer.from(b).toString("latin1")
const colors: TerminalColors = { palette: [null, "#aa0000"], foreground: "#cccccc", background: "#102030" }

test("colours are read from #rgb, #rrggbb and X11 rgb: specs", () => {
  expect(normalizeColor("#ABC")).toBe("#aabbcc")
  expect(normalizeColor("#102030")).toBe("#102030")
  expect(normalizeColor("rgb:1010/2020/3030")).toBe("#102030")
  expect(normalizeColor("rgb:ffff/8000/0000")).toBe("#ff8000")
  expect(normalizeColor("rgb:f/8/0")).toBe("#ff8800")
  for (const bad of ["", "red", "#12345", "rgb:1/2", 7, null]) expect(normalizeColor(bad)).toBeNull()
})

test("a colour report names something or is nothing; later reports replace what they name", () => {
  expect(parseColors({})).toBeNull()
  expect(parseColors({ palette: ["nope"], background: "blue" })).toBeNull()
  const first = parseColors({ palette: ["#000000", "bad"], background: "#102030" })!
  expect(first).toEqual({ palette: ["#000000", null], foreground: null, background: "#102030" })
  const merged = mergeColors(first, parseColors({ palette: [null, "#aa0000"], foreground: "#cccccc" })!)
  expect(merged).toEqual({ palette: ["#000000", "#aa0000"], foreground: "#cccccc", background: "#102030" })
})

test("colour queries are answered with the known colours, in the query's own terminator", () => {
  const q = new ColorQueries()
  expect(q.answer(enc("\x1b]11;?\x1b\\"), colors)).toBe("\x1b]11;rgb:1010/2020/3030\x1b\\")
  expect(q.answer(enc("\x1b]10;?\x07"), colors)).toBe("\x1b]10;rgb:cccc/cccc/cccc\x07")
  // OSC 10;?;? asks for the text colour and then the background.
  expect(q.answer(enc("\x1b]10;?;?\x07"), colors)).toBe("\x1b]10;rgb:cccc/cccc/cccc\x07\x1b]11;rgb:1010/2020/3030\x07")
  // Palette entries come in pairs; unknown ones get no answer.
  expect(q.answer(enc("\x1b]4;1;?;0;?;300;?\x07"), colors)).toBe("\x1b]4;1;rgb:aaaa/0000/0000\x07")
  // Setting a colour is not a query.
  expect(q.answer(enc("\x1b]11;#ffffff\x07"), colors)).toBe("")
  expect(q.answer(enc("plain output \x1b[31mred\x1b[0m"), colors)).toBe("")
})

test("with no colours known, colour queries go unanswered", () => {
  expect(new ColorQueries().answer(enc("\x1b]11;?\x1b\\"), null)).toBe("")
})

test("a query split across output chunks is answered once it completes", () => {
  const q = new ColorQueries()
  expect(q.answer(enc("text \x1b]1"), colors)).toBe("")
  expect(q.answer(enc("1;?\x1b"), colors)).toBe("")
  expect(q.answer(enc("\\ more"), colors)).toBe("\x1b]11;rgb:1010/2020/3030\x1b\\")
  // Split right after the escape.
  expect(q.answer(enc("abc\x1b"), colors)).toBe("")
  expect(q.answer(enc("]10;?\x07"), colors)).toBe("\x1b]10;rgb:cccc/cccc/cccc\x07")
})

test("clients leave out the replies the daemon gives and keep everything typed", () => {
  const f = new ReplyFilter()
  const typed = "hi\x1b[A\x1b[1;5C\x1b[200~paste\x1b[201~"
  const replies = [
    "\x1b[?1;2c", // DA1
    "\x1b[>0;276;0c", // DA2
    "\x1b[0n", // DSR
    "\x1b[?2004;1$y", // DECRPM
    "\x1bP1$r0m\x1b\\", // DECRQSS
    "\x1b[?5;10;1R", // DECXCPR
  ]
  // Typing that arrives between replies.
  const out = f.filter(enc(replies.slice(0, 2).join("") + typed + replies.slice(2).join("")))
  expect(dec(out.data)).toBe(typed)
  expect(out.colors).toBeNull()
  const plain = enc("no escapes")
  expect(f.filter(plain).data).toBe(plain)
})

test("colour reports are left out too, and what they say is kept", () => {
  const out = new ReplyFilter().filter(
    enc("a\x1b]11;rgb:1010/2020/3030\x1b\\b\x1b]10;rgb:cc/cc/cc\x07\x1b]4;1;#aa0000\x07c"),
  )
  expect(dec(out.data)).toBe("abc")
  expect(out.colors?.background).toBe("#102030")
  expect(out.colors?.foreground).toBe("#cccccc")
  expect(out.colors?.palette[1]).toBe("#aa0000")
})

test("a cursor position report is a reply only after the session asked for one", () => {
  const f = new ReplyFilter()
  // Shift+F3 in some keyboard encodings looks exactly like a position report.
  expect(dec(f.filter(enc("\x1b[1;2R")).data)).toBe("\x1b[1;2R")
  f.noteOutput("\x1b[6n")
  expect(dec(f.filter(enc("\x1b[12;40R")).data)).toBe("")
  expect(dec(f.filter(enc("\x1b[1;2R")).data)).toBe("\x1b[1;2R")
})

test("when the daemon can't answer, only the owning terminal's answers reach the agent", () => {
  const gate = new ReplyGate()
  gate.add(1)
  gate.add(2)
  const da = "\x1b[?61;4c"
  // Both terminals answer the agent's device-attributes query: only the owner's goes through.
  expect(gate.input(1, enc(da), 1)).toEqual({ data: enc(da), typed: false })
  const other = gate.input(2, enc(da), 1)
  expect([dec(other.data), other.typed]).toEqual(["", false])
  // With no owner yet, a terminal's answers go through.
  expect(dec(gate.input(2, enc(da), null).data)).toBe(da)
  // Typing from the other terminal goes through without its answers, and counts as typing.
  const mixed = gate.input(2, enc("ls" + da + "\r"), 1)
  expect([dec(mixed.data), mixed.typed]).toEqual(["ls\r", true])
  // A cursor position report is an answer only after the session asked; before that it is a key.
  const cpr = "\x1b[12;40R"
  expect(gate.input(2, enc(cpr), 1)).toEqual({ data: enc(cpr), typed: true })
  gate.noteOutput("\x1b[6n")
  expect(gate.input(2, enc(cpr), 1)).toEqual({ data: enc(""), typed: false })
  expect(gate.input(1, enc(cpr), 1)).toEqual({ data: enc(cpr), typed: false })
  gate.drop(2)
})

test("ConPTY command lines quote arguments the way the C runtime reads them back", () => {
  expect(quoteArg("plain")).toBe("plain")
  expect(quoteArg("")).toBe('""')
  expect(quoteArg("two words")).toBe('"two words"')
  expect(quoteArg('say "hi"')).toBe('"say \\"hi\\""')
  expect(quoteArg("C:\\dir with space\\")).toBe('"C:\\dir with space\\\\"')
  expect(quoteArg("C:\\no\\quotes\\needed\\")).toBe("C:\\no\\quotes\\needed\\")
  expect(quoteArg('a\\"b c')).toBe('"a\\\\\\"b c"')
})

test("the environment a daemon or agent inherits has one PATH on Windows, the last given", () => {
  const env = cleanInheritedEnv({ Path: "old", A: "1", PATH: "new", ARCO_SESSION_ID: "x" })
  expect(env).toEqual(process.platform === "win32" ? { A: "1", PATH: "new" } : { Path: "old", A: "1", PATH: "new" })
})

test("ConPTY environment blocks are sorted, one entry per name whatever its case", () => {
  const block = environmentBlock({ b: "2", Path: "x", PATH: "y", "=C:": "C:\\", "": "skip", "BAD=NAME": "z" })
  expect(block.toString("utf16le")).toBe("=C:=C:\\\0b=2\0PATH=y\0\0")
})
