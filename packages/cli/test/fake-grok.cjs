// A stand-in for Grok Build's CLI (`grok`) in tests: no model, no tokens. It takes the same
// arguments, runs the hooks of every file in ~/.grok/hooks/ as grok 1.0 does (an entry with `args`
// is one program started directly, no shell; camelCase payloads with Claude's snake_case aliases on
// stdin), and "works" on each prompt by writing every file named like "write <name>.txt" (not in a
// read-only sandbox). Stop carries the turn's last message. A prompt with [interrupt] ends with
// StopCancelled instead; one with [limit] with StopFailure on the plan's usage limit.
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")
const { execFileSync } = require("node:child_process")

const args = process.argv.slice(2)
if (args.includes("--version")) {
  process.stdout.write("0.0.0 (stand-in)\n")
  process.exit(0)
}
// A login is <GROK_HOME>/auth.json, keyed by issuer and client as grok keeps it.
const authFile = path.join(process.env.GROK_HOME || path.join(os.homedir(), ".grok"), "auth.json")
if (args[0] === "models") {
  const login = fs.existsSync(authFile) ? "You are logged in with grok.com." : "You are not authenticated."
  process.stdout.write(`${login}\n\nDefault model: grok-5-code\n\nAvailable models:\n  * grok-5-code (default)\n  - grok-5-mini\n`)
  process.exit(0)
}
if (args[0] === "logout") {
  fs.rmSync(authFile, { force: true })
  process.exit(0)
}
const valued = new Set(["--session-id", "-s", "--resume", "-r", "--model", "-m", "--effort", "--sandbox", "--cwd", "--allow", "--deny"])
const opt = (name) => {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : null
}
const positional = args.filter((a, i) => !a.startsWith("-") && !valued.has(args[i - 1]))
const sessionId = opt("--session-id") || opt("--resume") || "11111111-2222-4333-8444-" + String(process.pid).padStart(12, "0")
const grokHome = process.env.GROK_HOME || path.join(os.homedir(), ".grok")
if (process.env.FAKE_GROK_LOG) {
  const line = { args, cwd: process.cwd(), arcoTools: process.env.ARCO_TOOLS ?? null, folderTrust: process.env.GROK_FOLDER_TRUST ?? null, session: process.env.ARCO_SESSION_ID ?? null }
  fs.appendFileSync(process.env.FAKE_GROK_LOG, JSON.stringify(line) + "\n")
}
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
        const how = { input: payload, stdio: ["pipe", "ignore", "ignore"], windowsHide: true, timeout: 15000 }
        try {
          if (Array.isArray(h.args)) execFileSync(h.command, h.args, how)
          else execFileSync(bash, ["-c", h.command], how)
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
  const report = written.length ? `Report: wrote ${written.join(", ")}` : "Report: looked around, changed nothing"
  process.stdout.write(`${report}\r\n`)
  const said = (text) => ({ lastAssistantMessage: text, last_assistant_message: text })
  if (prompt.includes("[interrupt]")) return setTimeout(() => hook("StopCancelled", { reason: "user_interrupt", ...said("") }), 300)
  if (prompt.includes("[limit]")) {
    const details = "You've reached your usage limit for this plan. It resets in 3 hours."
    return setTimeout(() => hook("StopFailure", { error: "rate_limit", errorDetails: details, error_details: details, ...said(details) }), 300)
  }
  setTimeout(() => hook("Stop", { stopHookActive: false, stop_hook_active: false, ...said(report) }), 300)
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
