// A stand-in for Claude Code in tests: no model, no tokens. It takes the same arguments, runs the
// hooks from --settings the way Claude Code does, and "works" on each prompt:
//   - a review prompt (mentions ARCO_REVIEW.md) writes a review; the verdict is "approve" when the
//     reviewed task contains [approve], otherwise "changes_requested"
//   - a reviewer's findings write fixed.txt
//   - any other prompt writes every file named like "write <name>.txt"
const fs = require("node:fs")
const path = require("node:path")
const { execFileSync } = require("node:child_process")

const args = process.argv.slice(2)
if (args.includes("--version")) {
  process.stdout.write("0.0.0 (stand-in)\n")
  process.exit(0)
}
const opt = (name) => {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : null
}
const settings = JSON.parse(fs.readFileSync(opt("--settings"), "utf8"))
const sessionId = opt("--session-id") || opt("--resume") || "fake-session"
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
  process.stdout.write(`done: ${prompt.split(/\r?\n/)[0].slice(0, 60)}\r\n`)
  // Claude Code's Stop hook carries the turn's last message.
  const report = written.length ? `Report: wrote ${written.join(", ")}` : "Report: looked around, changed nothing"
  written = []
  setTimeout(() => hook("Stop", { stop_hook_active: false, last_assistant_message: report }), 300)
}
let written = []

process.stdout.write("fake agent ready\r\n")
hook("SessionStart", { source: opt("--resume") ? "resume" : "startup", transcript_path: null })
if (positional.length) setTimeout(() => work(positional.join(" ")), 200)

// Typed prompts: collect until input goes quiet (pastes arrive in pieces), then work on them.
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
