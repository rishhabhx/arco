// a stand-in for OpenCode in tests: no model. it keeps its session where OpenCode does
// (<XDG_DATA_HOME>/opencode/opencode.db: session_v2 and session_message) and "works" on each
// prompt: it writes every file named like "write <name>.txt" and ends the turn with a report as its
// last message. a prompt containing [limit] fails the turn on the free plan's limit, recorded the
// way OpenCode records it and never shown on screen; one with [autherror] fails it on a bad key.
//
// each turn is recorded all at once, FAKE_OPENCODE_TURN_MS (default 4000) after it starts: by then
// the screen has been quiet for a while, so the records are the only way to tell the turn ended. a
// prompt containing [hold] is recorded only once the file FAKE_OPENCODE_RELEASE exists, so a test
// can look at the session in between without racing the clock; one containing [late] shows nothing
// for its first 4 s.
process.emitWarning = () => {}
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")

const args = process.argv.slice(2)
if (args.includes("--version")) {
  process.stdout.write("0.0.0 (stand-in)\n")
  process.exit(0)
}
const { DatabaseSync } = require("node:sqlite")
const opt = (name) => {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : null
}
const sessionId = opt("--session") || `ses_fake${process.pid}`
const config = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT || "{}")
const dataDir = path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share"), "opencode")
fs.mkdirSync(dataDir, { recursive: true })
const db = new DatabaseSync(path.join(dataDir, "opencode.db"))
db.exec("pragma busy_timeout = 10000")
db.exec(`create table if not exists session_v2 (
  id text primary key, parent_id text, directory text, title text, model text, cost real,
  tokens_input integer, tokens_output integer, tokens_reasoning integer, tokens_cache_read integer, tokens_cache_write integer,
  time_created integer, time_updated integer, time_busy integer, time_idle integer, idle_outcome text, time_archived integer)`)
db.exec("create table if not exists session_message (id text primary key, session_id text, type text, seq integer, time_created integer, time_updated integer, data text)")

const started = Date.now()
const model = config.model ? JSON.stringify({ id: config.model }) : null
db.prepare(
  `insert into session_v2 (id, directory, title, model, cost, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write, time_created, time_updated)
   values (?, ?, null, ?, 0, 0, 0, 0, 0, 0, ?, ?) on conflict(id) do update set time_updated = excluded.time_updated`,
).run(sessionId, process.cwd(), model, started, started)

let seq = (db.prepare("select max(seq) as n from session_message where session_id = ?").get(sessionId)?.n ?? 0) + 0
const message = (type, at, data) => {
  seq++
  db.prepare("insert into session_message (id, session_id, type, seq, time_created, time_updated, data) values (?, ?, ?, ?, ?, ?, ?)").run(
    `msg_${process.pid}_${seq}`, sessionId, type, seq, at, at, JSON.stringify(data),
  )
}

function work(prompt) {
  const busy = Date.now()
  process.stdout.write(`thinking about: ${prompt.split(/\r?\n/)[0].slice(0, 60)}\r\n`)
  const record = () => {
    const limited = prompt.includes("[limit]") || prompt.includes("[autherror]")
    const error = prompt.includes("[limit]")
      ? { type: "provider.free-limit", message: "Free usage limit reached. Connect a provider or subscribe to keep going, or switch models.", status: 429 }
      : { type: "provider.auth", message: "Invalid API key for provider opencode", status: 401 }
    const written = []
    if (!limited) {
      for (const m of prompt.matchAll(/write ([\w.-]+\.txt)/g)) {
        fs.writeFileSync(m[1], `${m[1]}\n`)
        written.push(m[1])
      }
    }
    const idle = Date.now()
    const report = written.length ? `Report: wrote ${written.join(", ")}` : "Report: looked around, changed nothing"
    message("user", busy, { time: { created: busy }, text: prompt })
    message("assistant", busy, { time: { created: busy, completed: idle }, content: limited ? [] : [{ type: "text", text: report }] })
    message("idle", idle, {
      time: { created: idle },
      outcome: limited ? "failed" : "succeeded",
      ...(limited ? { error } : {}),
    })
    db.prepare(
      `update session_v2 set time_busy = ?, time_idle = ?, time_updated = ?, idle_outcome = ?,
         tokens_input = tokens_input + ?, tokens_output = tokens_output + ? where id = ?`,
    ).run(busy, idle, idle, limited ? "failed" : "succeeded", limited ? 0 : 10, limited ? 0 : 5, sessionId)
  }
  const release = prompt.includes("[hold]") && process.env.FAKE_OPENCODE_RELEASE
  if (!release) return void setTimeout(record, Number(process.env.FAKE_OPENCODE_TURN_MS || 4000))
  const poll = setInterval(() => {
    if (!fs.existsSync(release)) return
    clearInterval(poll)
    record()
  }, 100)
}

// a first prompt containing [late] keeps the screen empty for 4 s: its records are read before any output.
const first = opt("--prompt")
setTimeout(
  () => {
    process.stdout.write("fake opencode ready\r\n")
    if (first) setTimeout(() => work(first), 200)
  },
  first?.includes("[late]") ? 4000 : 0,
)

// typed prompts: collect until input goes quiet (pastes arrive in pieces), then work on them.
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
