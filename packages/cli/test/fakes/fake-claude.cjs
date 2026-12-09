// a stand-in for Claude Code in tests: no model, no tokens. it takes the same arguments, runs the
// hooks from --settings the way Claude Code does, and "works" on each prompt:
//   - a review prompt (mentions ARCO_REVIEW.md) writes a review; the verdict is "approve" when the
//     reviewed task contains [approve], otherwise "changes_requested"
//   - a reviewer's findings write fixed.txt
//   - any other prompt writes every file named like "write <name>.txt"
// with CLAUDE_CONFIG_DIR set it also keeps the conversation's record there, as
// projects/<folder>/<id>.jsonl, and `auth status` / `auth login` read and write a login in it.
// FAKE_CLAUDE_STRICT_RESUME=1 makes --resume fail when that folder has no record of the id. A
// config folder holding fake-first-run gets Claude Code's first-run setup (its theme, then its
// security notes, each until Enter) before the session starts.
const fs = require("node:fs")
const path = require("node:path")
const { execFileSync } = require("node:child_process")

const args = process.argv.slice(2)
if (args.includes("--version")) {
  process.stdout.write("0.0.0 (stand-in)\n")
  process.exit(0)
}
// stream-json (-p --input-format stream-json): control requests and turns, one JSON message a line each way.
//   initialize       its login's email, and two models
//   get_usage        5h and weekly windows: <config>/fake-usage.json ({"five": n, "week": n}) or 12% and 34%
//   set_model        what the next turns say they run on
//   a user message   "ok: <text>" as one assistant message and a result. one that starts "ask <tool>" asks arco first whether
//                    <tool> may run (can_use_tool) and says what it was told; "write <name>.txt" writes it.
// --resume <id> goes on with that conversation; otherwise a new one, its id from FAKE_CLAUDE_SESSION or made up.
if (args[args.indexOf("--input-format") + 1] === "stream-json") {
  const cfg = process.env.CLAUDE_CONFIG_DIR || null
  const login = cfg && fs.existsSync(path.join(cfg, "fake-login.json")) ? JSON.parse(fs.readFileSync(path.join(cfg, "fake-login.json"), "utf8")) : null
  const usageFile = cfg && path.join(cfg, "fake-usage.json")
  const valueOf = (name) => {
    const i = args.indexOf(name)
    return i >= 0 ? args[i + 1] : null
  }
  const session = valueOf("--resume") || process.env.FAKE_CLAUDE_SESSION || `fake-${process.pid}-${Date.now()}`
  let model = valueOf("--model") || "default"
  let started = false
  let seq = 0
  const asked = new Map()
  const send = (m) => process.stdout.write(JSON.stringify(m) + "\n")
  const ask = (request) =>
    new Promise((resolve) => {
      const id = `fake-${++seq}`
      asked.set(id, resolve)
      send({ type: "control_request", request_id: id, request })
    })
  const iso = (ms) => new Date(Date.now() + ms).toISOString()
  const log = (entry) => process.env.FAKE_CLAUDE_LOG && fs.appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify(entry) + "\n")
  log({ stream: true, args, session })
  // FAKE_CLAUDE_LOST names a file of conversation ids that are gone: --resume of one ends as Claude Code does, a
  // result that says nothing and "No conversation found" before it answers anything.
  const lost = process.env.FAKE_CLAUDE_LOST
  if (valueOf("--resume") && lost && fs.existsSync(lost) && fs.readFileSync(lost, "utf8").split(/\s+/).includes(session)) {
    send({ type: "result", subtype: "error_during_execution", is_error: true, num_turns: 0, session_id: session, usage: { input_tokens: 0, output_tokens: 0 } })
    process.stderr.write(`No conversation found with session ID: ${session}\n`)
    process.exitCode = 1
    return
  }
  async function turn(text) {
    log({ turn: text.slice(0, 4000), model })
    if (!started) {
      started = true
      send({ type: "system", subtype: "init", session_id: session, model, cwd: process.cwd(), tools: ["Bash", "Write"] })
    }
    let reply = `ok: ${text}`
    const tool = /^ask (\w+)/.exec(text)
    if (tool) {
      const id = `toolu_${++seq}`
      send({ type: "assistant", session_id: session, message: { id: `msg_${seq}`, role: "assistant", model, content: [{ type: "tool_use", id, name: tool[1], input: { command: "echo hi" } }] } })
      const answer = await ask({ subtype: "can_use_tool", tool_name: tool[1], input: { command: "echo hi" }, tool_use_id: id })
      const allowed = answer && answer.behavior === "allow"
      send({ type: "user", session_id: session, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: allowed ? "hi" : "denied", is_error: !allowed }] } })
      reply = allowed ? `${tool[1]} was allowed` : `${tool[1]} was denied`
    }
    for (const m of text.matchAll(/write ([\w.-]+\.txt)/g)) fs.writeFileSync(m[1], `${m[1]}\n`)
    send({ type: "assistant", session_id: session, message: { id: `msg_${++seq}`, role: "assistant", model, content: [{ type: "text", text: reply }] } })
    send({ type: "result", subtype: "success", is_error: false, session_id: session, result: reply, usage: { input_tokens: 10, output_tokens: 5 }, total_cost_usd: 0 })
  }
  let chain = Promise.resolve()
  let buf = ""
  process.stdin.setEncoding("utf8")
  process.stdin.on("data", (d) => {
    buf += d
    let i
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim()
      buf = buf.slice(i + 1)
      if (!line) continue
      const m = JSON.parse(line)
      if (m.type === "control_response") {
        const r = m.response || {}
        const resolve = asked.get(r.request_id)
        asked.delete(r.request_id)
        if (resolve) resolve(r.subtype === "success" ? r.response : null)
        continue
      }
      if (m.type === "control_request") {
        const r = m.request || {}
        const ok = (response) => send({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response } })
        if (r.subtype === "initialize")
          ok({
            account: { email: login ? login.email : null, organization: null, subscriptionType: login ? "max" : null },
            models: [
              { value: "default", displayName: "Default" },
              { value: "haiku", displayName: "Haiku", supportedEffortLevels: ["low", "high"] },
            ],
          })
        else if (r.subtype === "get_usage") {
          const u = usageFile && fs.existsSync(usageFile) ? JSON.parse(fs.readFileSync(usageFile, "utf8")) : { five: 12, week: 34 }
          ok({
            subscription_type: "max",
            rate_limits_available: Boolean(login),
            rate_limits: {
              five_hour: { utilization: u.five, resets_at: iso(2 * 3600_000) },
              seven_day: { utilization: u.week, resets_at: iso(5 * 86400_000) },
            },
          })
        } else if (r.subtype === "set_model") {
          model = r.model || "default"
          ok({})
        } else if (r.subtype === "interrupt") ok({})
        else send({ type: "control_response", response: { subtype: "error", request_id: m.request_id, error: `unknown ${r.subtype}` } })
        continue
      }
      if (m.type === "user") {
        const text = (m.message.content || []).map((c) => c.text || "").join("")
        chain = chain.then(() => turn(text))
      }
    }
  })
  process.stdin.on("end", () => chain.then(() => process.exit(0)))
  return
}
// -p: one answer and out. asked to name a task, it names it, but only in a run arco marks as its
// own and that leaves no saved conversation behind (one would show up as a session).
if (args.includes("-p")) {
  const prompt = args[args.length - 1] || ""
  const naming = prompt.includes("Name this coding task") && args.includes("--no-session-persistence") && process.env.ARCO_HELPER === "1"
  process.stdout.write(naming ?'{"title": "Fix the flaky login test", "branch": "fix/flaky-login-test"}\n' : "ok\n")
  process.exit(0)
}
const configDir = process.env.CLAUDE_CONFIG_DIR || null
const loginFile = configDir && path.join(configDir, "fake-login.json")
const limitFile = configDir && path.join(configDir, "fake-limit")
if (args[0] === "auth") {
  if (args[1] === "status") {
    const login = loginFile && fs.existsSync(loginFile) ? JSON.parse(fs.readFileSync(loginFile, "utf8")) : null
    process.stdout.write(
      JSON.stringify(login ? { loggedIn: true, authMethod: "claude.ai", email: login.email, orgName: null, subscriptionType: "max", configDirectory: configDir } : { loggedIn: false }) + "\n",
    )
    process.exit(login ? 0 : 1)
  }
  if (args[1] === "login" && loginFile) {
    // like the real one, it waits for the code from the browser.
    process.stdout.write("Paste code here if prompted > ")
    process.stdin.setEncoding("utf8")
    process.stdin.on("data", (d) => {
      if (!/[\r\n]/.test(d)) return
      fs.mkdirSync(configDir, { recursive: true })
      fs.writeFileSync(loginFile, JSON.stringify({ email: `${path.basename(configDir)}@example.com` }))
      process.stdout.write("\r\nLogin successful.\r\n")
      setTimeout(() => process.exit(0), 300)
    })
    return
  }
  if (args[1] === "logout" && loginFile) {
    fs.rmSync(loginFile, { force: true })
    process.stdout.write("Successfully logged out from your Anthropic account.\n")
    process.exit(0)
  }
  process.exit(1)
}
const opt = (name) => {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : null
}
const settings = JSON.parse(fs.readFileSync(opt("--settings"), "utf8"))
const sessionId = opt("--session-id") || opt("--resume") || "fake-session"
if (process.env.FAKE_CLAUDE_LOG) fs.appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({ interactive: true, args, cwd: process.cwd() }) + "\n")

// the conversation's record: found by id in any project folder, as Claude Code finds it.
function findRecord() {
  if (!configDir) return null
  const projects = path.join(configDir, "projects")
  let dirs = []
  try {
    dirs = fs.readdirSync(projects)
  } catch {}
  for (const d of dirs) {
    const f = path.join(projects, d, `${sessionId}.jsonl`)
    if (fs.existsSync(f)) return f
  }
  return null
}
let record = findRecord()
if (opt("--resume") && !record && process.env.FAKE_CLAUDE_STRICT_RESUME === "1") {
  process.stdout.write(`No conversation found with session ID: ${sessionId}\r\n`)
  setTimeout(() => process.exit(1), 300)
  return
}
let turn = 0
function remember(lines) {
  if (!configDir) return
  if (!record) record = path.join(configDir, "projects", process.cwd().replace(/[^A-Za-z0-9]/g, "-"), `${sessionId}.jsonl`)
  fs.mkdirSync(path.dirname(record), { recursive: true })
  const at = new Date().toISOString()
  fs.appendFileSync(record, lines.map((l) => JSON.stringify({ sessionId, cwd: process.cwd(), timestamp: at, ...l }) + "\n").join(""))
}
const valued = new Set(["--settings", "--session-id", "--resume", "--model", "--effort", "--mcp-config", "--permission-mode"])
const positional = args.filter((a, i) => !a.startsWith("--") && !valued.has(args[i - 1]))
const bash = process.platform === "win32" ? "bash" : "/bin/sh"

function hook(event, extra = {}) {
  const cmd = settings.hooks?.[event]?.[0]?.hooks?.[0]?.command
  if (!cmd) return
  const payload = JSON.stringify({ session_id: sessionId, cwd: process.cwd(), hook_event_name: event, ...extra })
  try {
    execFileSync(bash, ["-c", cmd], { input: payload, stdio: ["pipe", "ignore", "ignore"], windowsHide: true, timeout: 15000 })
  } catch {}
}

function work(prompt) {
  hook("UserPromptSubmit", { prompt })
  if (prompt.includes("ARCO_REVIEW.md")) {
    const verdict = prompt.includes("[approve]") ? "approve" : "changes_requested"
    fs.writeFileSync("ARCO_REVIEW.md", `VERDICT: ${verdict}\n${verdict === "approve" ? "" : "- [medium] a.txt:1 - needs a second line\n"}`)
  } else if (/looked at your changes/.test(prompt)) {
    fs.writeFileSync("fixed.txt", "fixed\n")
  } else {
    for (const m of prompt.matchAll(/write ([\w.-]+\.txt)/g)) {
      fs.writeFileSync(m[1], `${m[1]}\n`)
      written.push(m[1])
    }
  }
  const id = `${sessionId}-${process.pid}-${++turn}`
  remember([
    { type: "user", message: { content: prompt } },
    { type: "assistant", message: { id, model: "claude-stand-in", usage: { input_tokens: 10, output_tokens: 5 } } },
    { type: "system", subtype: "turn_duration" },
  ])
  process.stdout.write(`done: ${prompt.split(/\r?\n/)[0].slice(0, 60)}\r\n`)
  // Claude Code's Stop hook carries the turn's last message.
  const report = written.length ? `Report: wrote ${written.join(", ")}` : "Report: looked around, changed nothing"
  written = []
  // an API error ends the turn with StopFailure instead of Stop: [overloaded] a passing one,
  // [badkey] one that needs a person, [5h] the plan's limit.
  // [limit <words>] (or a fake-limit file in the config folder, for every prompt): the plan's limit,
  // with those words after Claude Code's own.
  const limitWords = /\[limit ([^\]]*)\]/.exec(prompt)?.[1] ?? (limitFile && fs.existsSync(limitFile) ? fs.readFileSync(limitFile, "utf8").trim() : null)
  const failure = limitWords !== null
    ? { error: "rate_limit", last_assistant_message: `You've hit your 5-hour limit · ${limitWords}` }
    : prompt.includes("[overloaded]")
    ? { error: "overloaded", error_details: "529 Overloaded. Please try again in 10 seconds.", last_assistant_message: "API Error: 529 Overloaded" }
    : prompt.includes("[badkey]")
      ? { error: "authentication_failed", error_details: "Invalid API key", last_assistant_message: "API Error: Invalid API key · Please run /login" }
      : prompt.includes("[5h]")
        ? { error: "rate_limit", last_assistant_message: "You've hit your 5-hour limit · resets 5:40am" }
        : null
  if (failure) return setTimeout(() => hook("StopFailure", failure), 300)
  // "take your time" keeps the turn going for a while, to catch it mid-turn.
  setTimeout(() => hook("Stop", { stop_hook_active: false, last_assistant_message: report }), prompt.includes("take your time") ? 8000 : 300)
}
let written = []

function begin() {
  process.stdout.write("fake agent ready\r\n")
  hook("SessionStart", { source: opt("--resume") ? "resume" : "startup", transcript_path: null })
  if (positional.length) setTimeout(() => work(positional.join(" ")), 200)
}
const firstRunFile = configDir && path.join(configDir, "fake-first-run")
const SETUP = {
  theme: " Let's get started.\r\n\r\n Choose the text style that looks best with your terminal\r\n ❯ ✔ Dark mode\r\n     Light mode\r\n",
  notes: " Security notes:\r\n 1. Claude can make mistakes.\r\n\r\n Press Enter to continue\r\n",
}
const setup = firstRunFile && fs.existsSync(firstRunFile) ? ["theme", "notes"] : []
if (setup.length) process.stdout.write("\x1b[2J\x1b[H" + SETUP[setup[0]])
else begin()

// typed prompts: collect until input goes quiet (pastes arrive in pieces), then work on them.
let buf = ""
let timer = null
process.stdin.setEncoding("utf8")
process.stdin.on("data", (d) => {
  if (setup.length) {
    if (!/[\r\n]/.test(d)) return
    setup.shift()
    if (setup.length) return process.stdout.write("\x1b[2J\x1b[H" + SETUP[setup[0]])
    fs.rmSync(firstRunFile, { force: true })
    process.stdout.write("\x1b[2J\x1b[H")
    return begin()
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
