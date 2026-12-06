/**
 * attaching: the snapshot a client gets, written into a terminal of the same size, makes that terminal's screen and
 * cursor what the session's mirror holds.
 */
import { expect, test } from "bun:test"
import { Mirror } from "../src/terminal/pty.ts"

/** the mirror after `input`, and a copy rebuilt from its snapshot the way session.attach sends it. */
async function attach(input: string, cols = 10, rows = 5) {
  const mirror = new Mirror(cols, rows)
  mirror.write(input)
  const copy = new Mirror(cols, rows)
  copy.write(`\x1b[0m\x1b[H\x1b[2J${await mirror.snapshot()}`)
  return { mirror, copy }
}

/** the screen's rows and where the cursor is, once every write is parsed. */
async function state(m: Mirror) {
  await m.snapshot(0)
  const b = m.term.buffer.active
  return { screen: m.screenText().split("\n"), cursor: [b.cursorX, b.cursorY], alternate: b.type === "alternate" }
}

async function expectSame(input: string, after = "") {
  const { mirror, copy } = await attach(input)
  try {
    expect(await state(copy)).toEqual(await state(mirror))
    if (after) {
      mirror.write(after)
      copy.write(after)
      expect(await state(copy)).toEqual(await state(mirror))
    }
  } finally {
    mirror.dispose()
    copy.dispose()
  }
}

test("an empty row before a wrapped one stays empty", async () => {
  // a line wrapped onto a second row, whose first row was then erased.
  await expectSame("0123456789AB\x1b[1;1H\x1b[2K\x1b[5;1H")
  await expectSame("\x1b[?1049h\x1b[H0123456789AB\x1b[1;1H\x1b[2K\x1b[5;1H")
})

test("the cursor goes back where it was after a full last row", async () => {
  await expectSame("\x1b[5;1H0123456789\x1b[2;4H")
  await expectSame("\x1b[?1049h\x1b[5;1H\x1b[44m0123456789\x1b[0m\x1b[3;2H")
})

test("the normal screen's cursor is where it was when the program leaves the alternate screen", async () => {
  await expectSame("\x1b[5;1H0123456789\x1b[2;4H\x1b[?1049h\x1b[Hfull", "\x1b[?1049l")
})

test("the cursor stays put when origin mode is on", async () => {
  await expectSame("abc\x1b[?6h\x1b[3;5H")
})

test("a cursor just past a full row still wraps the next character", async () => {
  await expectSame("ab\r\n0123456789", "X")
})
