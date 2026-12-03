// A stand-in for Grok Build's CLI (`grok`) in tests: no model, no tokens. It takes the same
// arguments, runs the hooks of every file in ~/.grok/hooks/ (camelCase payloads on stdin), and
// "works" on each prompt by writing every file named like "write <name>.txt" (not in a read-only
// sandbox). Its Stop hook carries no message: the docs don't promise one.
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")
const { execFileSync } = require("node:child_process")

const args = process.argv.slice(2)
if (args.includes("--version")) {
  process.stdout.write("0.0.0 (stand-in)\n")
  process.exit(0)
}
if (args[0] === "models") {
  process.stdout.write("grok-5-code\ngrok-5-mini\n")
  process.exit(0)
}
const valued = new Set(["--session-id", "-s", "--resume", "-r", "--model", "-m", "--effort", "--sandbox", "--cwd"])
const opt = (name) => {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : null
}
const positional = args.filter((a, i) => !a.startsWith("-") && !valued.has(args[i - 1]))
const sessionId = opt("--session-id") || opt("--resume") || "11111111-2222-4333-8444-" + String(process.pid).padStart(12, "0")
const grokHome = process.env.GROK_HOME || path.join(os.homedir(), ".grok")
if (process.env.FAKE_GROK_LOG) fs.appendFileSync(process.env.FAKE_GROK_LOG, JSON.stringify({ args, cwd: process.cwd(), arcoTools: process.env.ARCO_TOOLS ?? null, session: process.env.ARCO_SESSION_ID ?? null }) + "\n")
const bash = process.platform === "win32" ? "bash" : "/bin/sh"

function hook(event, extra = {}) {
  const dir = path.join(grokHome, "hooks")
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith(".json")) : []
  const payload = JSON.stringify({ hookEventName: event, sessionId, cwd: process.cwd(), workspaceRoot: process.cwd(), ...extra })
  for (const f of files) {
    let cfg
    try {
      cfg = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"))
    } catch {
      continue
    }
    for (const group of cfg.hooks?.[event] ?? []) {
      for (const h of group.hooks ?? []) {
        try {
          execFileSync(bash, ["-c", h.command], { input: payload, stdio: ["pipe", "ignore", "ignore"], windowsHide: true, timeout: 15000 })
        } catch {}
      }
    }
  }
}

function work(prompt) {
  hook("UserPromptSubmit", { prompt })
  const written = []
  for (const m of opt("--sandbox") === "read-only" ? [] : prompt.matchAll(/write ([\w.-]+\.txt)/g)) {
    fs.writeFileSync(m[1], `${m[1]}\n`)
    written.push(m[1])
  }
  process.stdout.write(`${written.length ? `Report: wrote ${written.join(", ")}` : "Report: looked around, changed nothing"}\r\n`)
  setTimeout(() => hook("Stop", { stopReason: "end_turn" }), 300)
}

process.stdout.write("fake grok ready\r\n")
hook("SessionStart", { source: opt("--resume") ? "resume" : "startup" })
if (positional.length) setTimeout(() => work(positional.join(" ")), 200)

let buf = ""
let timer = null
process.stdin.setEncoding("utf8")
process.stdin.on("data", (d) => {
  buf += d
  clearTimeout(timer)
  timer = setTimeout(() => {
    const text = buf.replace(/\x1b\[20[01]~/g, "").replace(/\r/g, "\n").trim()
    buf = ""
    if (text) work(text)
  }, 400)
})
setInterval(() => {}, 1000)
