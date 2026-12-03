// A stand-in for Antigravity's CLI (`agy`) in tests: no model, no tokens. It takes the same
// arguments, runs the hooks from ~/.gemini/config/hooks.json the way agy does (every named entry,
// a flat list of handlers per event, each command through cmd /c on Windows, camelCase payloads on
// stdin; a handler without a command makes agy drop the whole file), keeps a transcript in agy's
// step format, and "works" on each prompt by writing every file named like "write <name>.txt". A
// prompt saying "ask before running" puts up agy's permission prompt first, until a key is pressed.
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
  process.stdout.write("Fetching available models...\ngemini-4-pro\tGemini 4 Pro\ngemini-4-flash\tGemini 4 Flash\n")
  process.exit(0)
}
if (args[0] === "usage") {
  process.stdout.write("Gemini Models\tWeekly Limit Remaining\t75%\t2030-01-01T00:00:00Z\n")
  process.exit(0)
}
const opt = (name) => {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : null
}
// --settings: this session's settings (a file path here); a write_file deny rule stops edits.
const sessionSettings = opt("--settings") ? JSON.parse(fs.readFileSync(opt("--settings"), "utf8")) : {}
const writesDenied = (sessionSettings.permissions?.deny ?? []).includes("write_file(*)")
const conversationId = opt("--conversation") || "0a1b2c3d-0000-4000-8000-" + String(process.pid).padStart(12, "0")
const gemini = path.join(os.homedir(), ".gemini")
const brain = path.join(gemini, "antigravity-cli", "brain", conversationId, ".system_generated", "logs")
const transcriptPath = path.join(brain, "transcript_full.jsonl")
fs.mkdirSync(brain, { recursive: true })
if (process.env.FAKE_AGY_LOG) fs.appendFileSync(process.env.FAKE_AGY_LOG, JSON.stringify({ args, settings: sessionSettings, cwd: process.cwd(), arcoTools: process.env.ARCO_TOOLS ?? null, session: process.env.ARCO_SESSION_ID ?? null }) + "\n")
const FLAT_EVENTS = ["SessionStart", "PreInvocation", "PostInvocation", "Stop"]

function hooks() {
  let file
  try {
    file = JSON.parse(fs.readFileSync(path.join(gemini, "config", "hooks.json"), "utf8"))
  } catch {
    return {}
  }
  for (const entry of Object.values(file)) {
    for (const event of FLAT_EVENTS) {
      if ((entry?.[event] ?? []).some((h) => typeof h?.command !== "string" || !h.command)) return {}
    }
  }
  return file
}

function run(command, payload) {
  const shell =
    process.platform === "win32"
      ? ["cmd.exe", ["/d", "/s", "/c", `"${command}"`], { windowsVerbatimArguments: true }]
      : ["/bin/sh", ["-c", command], {}]
  try {
    execFileSync(shell[0], shell[1], { ...shell[2], input: payload, stdio: ["pipe", "ignore", "ignore"], windowsHide: true, timeout: 15000 })
  } catch {}
}

function hook(event, extra = {}) {
  const payload = JSON.stringify({ conversationId, rootConversationId: conversationId, transcriptPath, workspacePaths: [process.cwd()], cwd: process.cwd(), hookEventName: event, ...extra })
  for (const entry of Object.values(hooks())) {
    if (entry?.enabled === false) continue
    for (const h of entry?.[event] ?? []) run(h.command, payload)
  }
}

let step = 0
const say = (o) => fs.appendFileSync(transcriptPath, JSON.stringify({ step_index: step++, status: "DONE", ...o }) + "\n")
let started = false
let invocation = 0
let pendingPermission = null

function work(prompt) {
  if (!started) {
    started = true
    hook("SessionStart")
  }
  say({ source: "USER_EXPLICIT", type: "USER_INPUT", content: `<USER_REQUEST>\n${prompt}\n</USER_REQUEST>` })
  hook("PreInvocation", { invocationNum: invocation++, lastUserInput: prompt })
  if (/ask before running/.test(prompt)) {
    process.stdout.write("Requesting permission for:\r\n   git push\r\nRun this command?\r\n> 1. Yes, run command\r\n  4. No, cancel\r\n")
    pendingPermission = () => {
      process.stdout.write("\x1b[2J\x1b[Hran: git push\r\n")
      hook("PreInvocation", { invocationNum: invocation++, lastUserInput: prompt })
      finish(prompt)
    }
    return
  }
  finish(prompt)
}

function finish(prompt) {
  const written = []
  // Plan mode doesn't edit, nor does a session whose settings deny writes.
  for (const m of opt("--mode") === "plan" || writesDenied ? [] : prompt.matchAll(/write ([\w.-]+\.txt)/g)) {
    fs.writeFileSync(m[1], `${m[1]}\n`)
    written.push(m[1])
  }
  process.stdout.write(`done: ${prompt.split(/\r?\n/)[0].slice(0, 60)}\r\n`)
  const report = written.length ? `Report: wrote ${written.join(", ")}` : "Report: looked around, changed nothing"
  // Each model step reports its tokens: 1000 in and 20 out to call the tools, then 200 in (800 from
  // the cache) and 14 out for the reply.
  const model = opt("--model") || "gemini-4-pro"
  if (written.length) say({ source: "MODEL", type: "PLANNER_RESPONSE", model, input_tokens: 1000, cache_read_tokens: 0, output_tokens: 20, tool_calls: written.map((f) => ({ name: "write_file", args: { Path: f } })) })
  say({ source: "MODEL", type: "PLANNER_RESPONSE", model, input_tokens: 200, cache_read_tokens: 800, output_tokens: 14, content: report })
  setTimeout(() => hook("Stop", { executionNum: 0, terminationReason: "NO_TOOL_CALL", fullyIdle: true, continuationActive: false }), 300)
}

process.stdout.write("fake agy ready\r\n")
const first = opt("-i")
if (first) setTimeout(() => work(first), 200)

let buf = ""
let timer = null
process.stdin.setEncoding("utf8")
process.stdin.on("data", (d) => {
  buf += d
  clearTimeout(timer)
  timer = setTimeout(() => {
    const text = buf.replace(/\x1b\[20[01]~/g, "").replace(/\r/g, "\n").trim()
    buf = ""
    if (pendingPermission) {
      const answer = pendingPermission
      pendingPermission = null
      answer()
    } else if (text) work(text)
  }, 400)
})
setInterval(() => {}, 1000)
