/**
 * a program that asks its terminal for its colours the way Codex does, then prints what came back:
 *   probe fg=#rrggbb bg=#rrggbb c1=#rrggbb extra=N
 * ("none" where nothing answered; extra counts input characters that weren't colour reports).
 * on Windows it reads console key events (key-down characters), as Codex does; elsewhere raw stdin.
 */
const QUERY = "\x1b]10;?\x1b\\\x1b]11;?\x1b\\\x1b]4;1;?\x07"
const REPORT = /\x1b\](\d+);(?:(\d+);)?rgb:([0-9a-f]{4})\/([0-9a-f]{4})\/([0-9a-f]{4})(?:\x07|\x1b\\)/g
const WAIT_MS = 1500

async function readWindows(): Promise<string> {
  const { dlopen, FFIType: T, ptr } = await import("bun:ffi")
  const k32 = dlopen("kernel32.dll", {
    GetStdHandle: { args: [T.i32], returns: T.ptr },
    GetNumberOfConsoleInputEvents: { args: [T.ptr, T.ptr], returns: T.i32 },
    ReadConsoleInputW: { args: [T.ptr, T.ptr, T.u32, T.ptr], returns: T.i32 },
  }).symbols
  const input = k32.GetStdHandle(-10)!
  process.stdout.write(QUERY)
  const RECORD = 20 // INPUT_RECORD
  const records = new Uint8Array(RECORD * 64)
  const view = new DataView(records.buffer)
  const count = new Uint32Array(1)
  let text = ""
  const started = Date.now()
  while (Date.now() - started < WAIT_MS && (text.match(REPORT) ?? []).length < 3) {
    k32.GetNumberOfConsoleInputEvents(input, ptr(count))
    if (!count[0]) {
      await Bun.sleep(10)
      continue
    }
    k32.ReadConsoleInputW(input, ptr(records), 64, ptr(count))
    for (let i = 0; i < count[0]!; i++) {
      const o = i * RECORD
      // KEY_EVENT, key down: its UnicodeChar.
      if (view.getUint16(o, true) === 1 && view.getInt32(o + 4, true) !== 0)
        text += String.fromCharCode(view.getUint16(o + 14, true))
    }
  }
  return text
}

async function readPosix(): Promise<string> {
  process.stdin.setRawMode(true)
  let text = ""
  process.stdin.on("data", (d: Buffer) => (text += d.toString("latin1")))
  process.stdout.write(QUERY)
  const started = Date.now()
  while (Date.now() - started < WAIT_MS && (text.match(REPORT) ?? []).length < 3) await Bun.sleep(10)
  process.stdin.setRawMode(false)
  process.stdin.pause()
  return text
}

const text = process.platform === "win32" ? await readWindows() : await readPosix()
const found: Record<string, string> = {}
const rest = text.replace(REPORT, (_m, code: string, index: string | undefined, r: string, g: string, b: string) => {
  const key = code === "10" ? "fg" : code === "11" ? "bg" : `c${index}`
  found[key] = "#" + r.slice(0, 2) + g.slice(0, 2) + b.slice(0, 2)
  return ""
})
process.stdout.write(
  `\r\nprobe fg=${found.fg ?? "none"} bg=${found.bg ?? "none"} c1=${found.c1 ?? "none"} extra=${rest.length}\r\n`,
)
process.exit(0)

export {}
