// a stand-in for Codex's terminal UI as arco runs it, for its hooks. it takes hooks as -c flags
// (hooks.<Event>=[{ hooks = [{ type = "command", command = "...", ... }] }]) and, as Codex does, runs
// only those trusted in $CODEX_HOME/config.toml: with any it doesn't, it opens on "Hooks need review",
// and "2" then Enter (Trust all and continue) records them there as Codex would. hook commands run through
// PowerShell on Windows and sh elsewhere, with the event's JSON on stdin; notify (-c notify=[...])
// gets the turn's JSON as its last argument. a prompt with [ask] waits on an approval until a key is
// typed; one with [interrupt] is cut short (Interrupt, no Stop). each launch is a line in FAKE_CODEX_LOG.
const fs = require("node:fs")
const path = require("node:path")
const crypto = require("node:crypto")
const { spawn } = require("node:child_process")

const args = process.argv.slice(2)
if (args.includes("--version")) {
  process.stdout.write("codex-cli 0.0.0 (stand-in)\n")
  process.exit(0)
}
const overrides = []
const positional = []
for (let i = 0; i < args.length; i++) {
  if (args[i] === "-c") overrides.push(args[++i])
  else if (["-m", "-s"].includes(args[i])) i++
  else positional.push(args[i])
}
const hooks = {}
for (const o of overrides) {
  const m = /^hooks\.(\w+)=\[\{ hooks = \[\{ type = "command", command = ("(?:[^"\\]|\\.)*"), timeout = (\d+), async = (true|false) \}\] \}\]$/.exec(o)
  if (m) hooks[m[1]] = { type: "command", command: JSON.parse(m[2]), timeout: Number(m[3]), async: m[4] === "true" }
}
const notifyArg = overrides.find((o) => o.startsWith("notify="))
const notify = notifyArg ? JSON.parse(notifyArg.slice("notify=".length)) : null
const resumeId = positional[0] === "resume" ? positional[1] : null
const prompt = resumeId ? null : (positional[0] ?? null)
const home = process.env.CODEX_HOME
const threadId = resumeId || "019a0000-0000-7000-8000-" + String(process.pid).padStart(12, "0")
if (process.env.FAKE_CODEX_LOG) {
  fs.appendFileSync(process.env.FAKE_CODEX_LOG, JSON.stringify({ args, hooks: Object.keys(hooks), session: process.env.ARCO_SESSION_ID ?? null, home }) + "\n")
}

// Codex's trust: a sha256 of each hook's definition (compact JSON, keys sorted), kept per source.
const snake = (e) => e.replace(/[A-Z]/g, (c, i) => (i ? "_" : "") + c.toLowerCase())
const canonical = (v) =>
  Array.isArray(v) ? v.map(canonical) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical(v[k])])) : v
const hashOf = (event, h) => "sha256:" + crypto.createHash("sha256").update(JSON.stringify(canonical({ event_name: snake(event), hooks: [h] }))).digest("hex")
const configFile = path.join(home, "config.toml")
const trustedHashes = () => {
  const text = fs.existsSync(configFile) ? fs.readFileSync(configFile, "utf8") : ""
  return new Set([...text.matchAll(/trusted_hash = "(sha256:[0-9a-f]+)"/g)].map((m) => m[1]))
}
const source = path.join(path.parse(process.cwd()).root, "<session-flags>", "config.toml")
const untrusted = () => Object.entries(hooks).filter(([e, h]) => !trustedHashes().has(hashOf(e, h)))
let active = untrusted().length ? {} : hooks

// FAKE_CODEX_HOOK_DELAY_MS: hooks that take that long to start (a slow shell on a busy machine).
const hookDelay = Number(process.env.FAKE_CODEX_HOOK_DELAY_MS ?? 0)

function runHook(event, extra) {
  if (hookDelay) return void setTimeout(() => runHookNow(event, extra), hookDelay)
  runHookNow(event, extra)
}

function runHookNow(event, extra) {
  const h = active[event]
  if (!h) return
  const payload = JSON.stringify({ session_id: threadId, transcript_path: null, cwd: process.cwd(), hook_event_name: event, model: "gpt-stand-in", ...extra })
  const [cmd, cmdArgs] =
    process.platform === "win32" ? ["powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", h.command]] : ["sh", ["-c", h.command]]
  const p = spawn(cmd, cmdArgs, { stdio: ["pipe", "ignore", "ignore"], windowsHide: true })
  p.on("error", () => {})
  p.stdin.on("error", () => {})
  p.stdin.end(payload)
}

let turns = 0
let started = false
let asking = null
let reviewing = false
let choice = "1"

function work(text) {
  const turn = `turn-${process.pid}-${++turns}`
  if (!started) {
    started = true
    runHook("SessionStart", { source: resumeId ? "resume" : "startup" })
  }
  runHook("UserPromptSubmit", { turn_id: turn, prompt: text })
  process.stdout.write("• Working (0s • esc to interrupt)\r\n")
  if (text.includes("[interrupt]")) {
    return setTimeout(() => {
      process.stdout.write("■ Conversation interrupted - tell the model what to do differently.\r\n")
      runHook("Interrupt", { turn_id: turn })
    }, 300)
  }
  if (text.includes("[ask]")) {
    return setTimeout(() => {
      runHook("PermissionRequest", { turn_id: turn, tool_name: "shell_command", tool_input: { command: "node -e 1", description: "run it" } })
      process.stdout.write(
        "\x1b[2J\x1b[H  Would you like to run the following command?\r\n\r\n  $ node -e 1\r\n\r\n" +
          "› 1. Yes, proceed (y)\r\n  2. Yes, and don't ask again for this command in this session (a)\r\n  3. No, and tell Codex what to do differently (esc)\r\n",
      )
      asking = () => {
        process.stdout.write("\x1b[2J\x1b[H  ✓ ran node -e 1\r\n")
        setTimeout(() => finish(turn), 1500)
      }
    }, 300)
  }
  setTimeout(() => finish(turn), 600)
}

function finish(turn) {
  const reply = "Report: looked around, changed nothing"
  process.stdout.write(`• ${reply}\r\n› Ask Codex to do anything\r\n`)
  runHook("Stop", { turn_id: turn, stop_hook_active: false, last_assistant_message: reply })
  if (notify) {
    const json = JSON.stringify({ type: "agent-turn-complete", "thread-id": threadId, "turn-id": turn, cwd: process.cwd(), "last-assistant-message": reply })
    const p = spawn(notify[0], [...notify.slice(1), json], { stdio: "ignore", windowsHide: true })
    p.on("error", () => {})
  }
}

function ready() {
  process.stdout.write("\x1b[2J\x1b[H>_ Codex (stand-in)\r\n\r\n› Ask Codex to do anything\r\n")
  if (prompt) setTimeout(() => work(prompt), 200)
}

const waiting = untrusted()
if (waiting.length) {
  reviewing = true
  process.stdout.write(
    `\x1b[2J\x1b[H  Hooks need review\r\n  ${waiting.length} hooks are new or changed.\r\n  Hooks can run outside the sandbox after you trust them.\r\n\r\n` +
      "› 1. Review hooks\r\n  2. Trust all and continue\r\n  3. Continue without trusting (hooks won't run)\r\n",
  )
} else ready()

let buf = ""
let timer = null
if (process.stdin.isTTY) process.stdin.setRawMode(true)
process.stdin.setEncoding("utf8")
process.stdin.on("data", (d) => {
  if (reviewing) {
    // a number picks an answer; Enter gives it.
    const picked = /[123]/.exec(d)
    if (picked) choice = picked[0]
    if (!d.includes("\r")) return
    if (choice === "2") {
      // as Codex records trust: one table per hook, keyed by its source, event, group and handler.
      const lines = waiting.map(([e, h]) => `\n[hooks.state.'${source}:${snake(e)}:0:0']\ntrusted_hash = "${hashOf(e, h)}"\n`)
      fs.mkdirSync(home, { recursive: true })
      fs.appendFileSync(configFile, lines.join(""))
      active = hooks
    } else if (choice !== "3") return
    reviewing = false
    return ready()
  }
  if (asking) {
    const answer = asking
    asking = null
    return answer()
  }
  buf += d
  clearTimeout(timer)
  timer = setTimeout(() => {
    const text = buf.replace(/\x1b\[20[01]~/g, "").replace(/\r/g, "\n").trim()
    buf = ""
    if (text) work(text)
  }, 400)
})
setInterval(() => {}, 1000)
