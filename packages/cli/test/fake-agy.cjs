// A stand-in for Antigravity's CLI (`agy`) in tests: no model, no tokens. It takes the same
// arguments, runs the hooks from ~/.gemini/config/hooks.json the way agy does (every named entry,
// camelCase payloads on stdin), keeps a transcript, and "works" on each prompt by writing every
// file named like "write <name>.txt".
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
  process.stdout.write("Available models:\ngemini-4-pro    default\ngemini-4-flash\n")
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
const transcriptPath = path.join(brain, "transcript.jsonl")
fs.mkdirSync(brain, { recursive: true })
if (process.env.FAKE_AGY_LOG) fs.appendFileSync(process.env.FAKE_AGY_LOG, JSON.stringify({ args, settings: sessionSettings, cwd: process.cwd(), arcoTools: process.env.ARCO_TOOLS ?? null, session: process.env.ARCO_SESSION_ID ?? null }) + "\n")
const bash = process.platform === "win32" ? "bash" : "/bin/sh"

function hooks() {
  try {
    return JSON.parse(fs.readFileSync(path.join(gemini, "config", "hooks.json"), "utf8"))
  } catch {
    return {}
  }
}

function hook(event, extra = {}) {
  const payload = JSON.stringify({ conversationId, transcriptPath, workspacePaths: [process.cwd()], cwd: process.cwd(), hookEventName: event, ...extra })
  for (const entry of Object.values(hooks())) {
    for (const group of entry?.[event] ?? []) {
      for (const h of group.hooks ?? []) {
        try {
          execFileSync(bash, ["-c", h.command], { input: payload, stdio: ["pipe", "ignore", "ignore"], windowsHide: true, timeout: 15000 })
        } catch {}
      }
    }
  }
}

const say = (o) => fs.appendFileSync(transcriptPath, JSON.stringify(o) + "\n")
let started = false
let invocation = 0

function work(prompt) {
  if (!started) {
    started = true
    hook("SessionStart")
  }
  say({ type: "user_input", text: prompt })
  hook("PreInvocation", { invocationNum: invocation++, lastUserInput: prompt })
  const written = []
  // Plan mode doesn't edit, nor does a session whose settings deny writes.
  for (const m of opt("--mode") === "plan" || writesDenied ? [] : prompt.matchAll(/write ([\w.-]+\.txt)/g)) {
    fs.writeFileSync(m[1], `${m[1]}\n`)
    written.push(m[1])
  }
  process.stdout.write(`done: ${prompt.split(/\r?\n/)[0].slice(0, 60)}\r\n`)
  const report = written.length ? `Report: wrote ${written.join(", ")}` : "Report: looked around, changed nothing"
  say({ type: "agent_response", text: report })
  setTimeout(() => hook("Stop", { executionNum: 0, terminationReason: "done", fullyIdle: true, continuationActive: false }), 300)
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
    if (text) work(text)
  }, 400)
})
setInterval(() => {}, 1000)
