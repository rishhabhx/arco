// a stand-in coding agent for the load test (scripts/load.ts). it takes Claude Code's arguments, streams output
// the way a terminal ui redraws while it works, and runs the hooks from --settings the way Claude Code does (each
// through bash), every turn: UserPromptSubmit as a turn starts, Stop halfway through it. how long each hook took,
// and every second how many bytes it has written, are appended to LOAD_RESULTS as json lines.
//   LOAD_RATE      bytes of output a second (default 24000)
//   LOAD_TURN_MS   a turn every this many milliseconds (default 3000)
process.emitWarning = () => {}
const fs = require("node:fs")
const { spawn } = require("node:child_process")

const args = process.argv.slice(2)
if (args.includes("--version")) {
  process.stdout.write("0.0.0 (load stand-in)\n")
  process.exit(0)
}
const opt = (name) => {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : null
}
const settings = JSON.parse(fs.readFileSync(opt("--settings"), "utf8"))
const sessionId = opt("--session-id") || opt("--resume") || "load"
const results = process.env.LOAD_RESULTS
const arcoId = process.env.ARCO_SESSION_ID
const rate = Number(process.env.LOAD_RATE || 24000)
const turnMs = Number(process.env.LOAD_TURN_MS || 3000)
const bash = process.platform === "win32" ? "bash" : "/bin/sh"

function hook(event, extra = {}) {
  const cmd = settings.hooks?.[event]?.[0]?.hooks?.[0]?.command
  if (!cmd) return
  const start = Date.now()
  const p = spawn(bash, ["-c", cmd], { stdio: ["pipe", "ignore", "ignore"], windowsHide: true })
  p.on("error", () => {})
  p.stdin.on("error", () => {})
  p.stdin.end(JSON.stringify({ session_id: sessionId, cwd: process.cwd(), hook_event_name: event, ...extra }))
  p.on("exit", (code) => {
    if (results) fs.appendFileSync(results, `${JSON.stringify({ sid: arcoId, event, start, end: Date.now(), code })}\n`)
  })
}

// the live area: this many rows redrawn every frame, inside a synchronized update, with a finished line
// printed above it now and then (it scrolls up, as a log does).
const ROWS = 12
const WIDTH = 100
const FRAME_MS = 50
const perRow = Math.max(WIDTH, Math.round((rate * FRAME_MS) / 1000 / ROWS))
const WORDS = "reading writing editing checking running tests compiling linting searching thinking planning".split(" ")
const SPIN = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"
let tick = 0
let wrote = 0

/** one row of about `perRow` bytes and at most WIDTH characters: plain text, coloured where the budget allows. */
function row(n) {
  let text = `${SPIN[(tick + n) % SPIN.length]} ${WORDS[(tick + n) % WORDS.length]} `
  while (text.length < WIDTH) text += `${WORDS[(text.length + n) % WORDS.length]} `
  text = text.slice(0, WIDTH)
  const colourEvery = Math.max(1, Math.floor((WIDTH * 19) / Math.max(1, perRow - WIDTH)))
  let out = "\r\x1b[2K"
  for (let i = 0; i < text.length; i++) {
    if (perRow > WIDTH && i % colourEvery === 0) {
      const r = (tick * 7 + i * 3 + n * 11) % 256
      out += `\x1b[38;2;${r};${255 - r};${(r * 5) % 256}m`
    }
    out += text[i]
  }
  return `${out}\x1b[0m`
}

function frame() {
  tick++
  let out = "\x1b[?2026h"
  if (tick > 1) out += `\x1b[${ROWS - 1}A`
  if (tick % 20 === 0) out += `\r\x1b[2K\x1b[32m●\x1b[0m done: step ${tick / 20} of the turn\r\n`
  for (let n = 0; n < ROWS; n++) out += row(n) + (n < ROWS - 1 ? "\r\n" : "")
  out += "\x1b[?2026l"
  wrote += Buffer.byteLength(out)
  process.stdout.write(out)
}

process.stdin.on("data", () => {})
process.stdin.resume()
hook("SessionStart", { source: "startup", transcript_path: null })
setInterval(frame, FRAME_MS)
setInterval(() => {
  if (results) fs.appendFileSync(results, `${JSON.stringify({ sid: arcoId, event: "bytes", total: wrote, at: Date.now() })}\n`)
}, 1000)
let turn = 0
setInterval(() => {
  turn++
  hook("UserPromptSubmit", { prompt: `turn ${turn}` })
  setTimeout(() => hook("Stop", { stop_hook_active: false, last_assistant_message: `finished turn ${turn}` }), turnMs / 2)
}, turnMs)
