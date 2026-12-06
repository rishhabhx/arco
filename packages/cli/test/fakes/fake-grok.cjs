// a stand-in for Grok Build's CLI (`grok`) in tests: no model, no tokens. it takes the same
// arguments, runs the hooks of every file in ~/.grok/hooks/ as grok 1.0 does (an entry with `args`
// is one program started directly, no shell; camelCase payloads with Claude's snake_case aliases on
// stdin), and "works" on each prompt by writing every file named like "write <name>.txt" (not in a
// read-only sandbox). stop carries the turn's last message. a prompt with [interrupt] ends with
// StopCancelled instead; one with [limit] with StopFailure on the plan's usage limit, [rate] on a
// per-minute rate limit; one with [ask]
// first waits on a permission prompt until a key is typed.
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")
const { execFileSync } = require("node:child_process")

const args = process.argv.slice(2)
if (args.includes("--version")) {
  process.stdout.write("0.0.0 (stand-in)\n")
  process.exit(0)
}
// a login is <GROK_HOME>/auth.json, keyed by issuer and client as grok keeps it.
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

// the session's tokens and cost as grok keeps them, in <GROK_HOME>/sessions/<folder, URL-encoded>/<id>/usage.json:
// each turn adds 1200 input tokens (800 of them cached), 300 output, 50 reasoning and 25000000
// ticks (1e-10 USD each).
function countTurn() {
  const file = path.join(grokHome, "sessions", encodeURIComponent(process.cwd()), sessionId, "usage.json")
  let s = { inputTokens: 0, cachedReadTokens: 0, cacheCreationTokens: 0, outputTokens: 0, reasoningTokens: 0, costUsdTicks: 0 }
  try {
    s = { ...s, ...JSON.parse(fs.readFileSync(file, "utf8")).session }
  } catch {}
  s.inputTokens += 1200
  s.cachedReadTokens += 800
  s.outputTokens += 300
  s.reasoningTokens += 50
  s.costUsdTicks += 25000000
  s.primaryModelId = opt("--model") || "grok-5-code"
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify({ version: 1, session: s, updatedAt: new Date().toISOString() }))
}

// the answer to a permission prompt that is up: the next key typed.
let asking = null

function ask(then) {
  process.stdout.write("\x1b[2J\x1b[H  >  Allow (Arco) Wait?\r\n  3 (•) Yes\r\n  4 (○) No, reject (type to add feedback)\r\n")
  askHook()
  asking = then
}

function askHook() {
  hook("Notification", { message: "Grok needs your permission", notificationType: "permission_prompt", notification_type: "permission_prompt" })
}

function work(prompt) {
  hook("UserPromptSubmit", { prompt })
  if (!/\[ask(-late|-again)?\]/.test(prompt)) return finish(prompt)
  // as for a tool its auto-review can't judge: the prompt is drawn and Notification says so; nothing
  // reports the answer, the prompt just goes, and the turn goes on a while before it ends.
  ask(() => {
    process.stdout.write("\x1b[2J\x1b[H  running it\r\n")
    // [ask-late]: the answered prompt's report comes again, late (a slow hook).
    if (prompt.includes("[ask-late]")) askHook()
    // [ask-again]: another tool, another prompt, moments after the first was answered.
    if (prompt.includes("[ask-again]"))
      return setTimeout(() => ask(() => {
        process.stdout.write("\x1b[2J\x1b[H  running both\r\n")
        setTimeout(() => finish(prompt), 1000)
      }), 2000)
    setTimeout(() => finish(prompt), 3000)
  })
}

function finish(prompt) {
  const written = []
  for (const m of opt("--sandbox") === "read-only" ? [] : prompt.matchAll(/write ([\w.-]+\.txt)/g)) {
    fs.writeFileSync(m[1], `${m[1]}\n`)
    written.push(m[1])
  }
  const report = written.length ? `Report: wrote ${written.join(", ")}` : "Report: looked around, changed nothing"
  process.stdout.write(`${report}\r\n`)
  countTurn()
  const said = (text) => ({ lastAssistantMessage: text, last_assistant_message: text })
  if (prompt.includes("[interrupt]")) return setTimeout(() => hook("StopCancelled", { reason: "user_interrupt", ...said("") }), 300)
  if (prompt.includes("[rate]")) {
    const details = "API error (status 429 Too Many Requests): resource-exhausted: Too many requests. Requests per Minute (actual/limit): 22/21."
    return setTimeout(() => hook("StopFailure", { error: "rate_limit", errorDetails: details, error_details: details, ...said(`Turn failed: ${details}`) }), 300)
  }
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
// keys as they are typed, as grok reads them (a line-buffered terminal would hold a lone key).
if (process.stdin.isTTY) process.stdin.setRawMode(true)
process.stdin.setEncoding("utf8")
process.stdin.on("data", (d) => {
  if (asking) {
    const answer = asking
    asking = null
    return answer()
  }
  // what's typed is submitted on Enter, as grok's composer does: a paste comes first, its Enter after.
  buf += d
  const end = buf.lastIndexOf("\r")
  if (end < 0) return
  const text = buf.slice(0, end).replace(/\x1b\[20[01]~/g, "").replace(/\r/g, "\n").trim()
  buf = buf.slice(end + 1)
  if (text) work(text)
})
setInterval(() => {}, 1000)
