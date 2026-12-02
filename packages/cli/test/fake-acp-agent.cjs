// A stand-in ACP agent for tests: JSON-RPC over stdio, no model. Each prompt:
//   - "write <name>.txt" creates the file (as a tool call)
//   - "needs permission" asks the client first and reports what was chosen
//   - anything else is echoed back
// Sessions are saved in FAKE_ACP_HOME so session/load can replay them after a restart.
const fs = require("node:fs")
const path = require("node:path")

const home = process.env.FAKE_ACP_HOME || require("node:os").tmpdir()
let nextId = 1
const pending = new Map()
let buf = ""

const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n")
const update = (sessionId, u) => send({ method: "session/update", params: { sessionId, update: u } })
const say = (sessionId, text) => update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } })
const ask = (method, params) =>
  new Promise((resolve) => {
    const id = nextId++
    pending.set(id, resolve)
    send({ id, method, params })
  })
const file = (id) => path.join(home, `fake-acp-${id}.json`)
const load = (id) => (fs.existsSync(file(id)) ? JSON.parse(fs.readFileSync(file(id), "utf8")) : null)
const save = (s) => fs.writeFileSync(file(s.id), JSON.stringify(s))

async function prompt(params) {
  const s = load(params.sessionId)
  const text = params.prompt.map((p) => p.text || "").join("")
  s.history.push(text)
  save(s)
  if (/needs permission/.test(text)) {
    update(s.id, { sessionUpdate: "tool_call", toolCallId: "t1", title: "Run rm -rf build", kind: "execute", status: "pending" })
    const r = await ask("session/request_permission", {
      sessionId: s.id,
      toolCall: { toolCallId: "t1", title: "Run rm -rf build", kind: "execute" },
      options: [
        { optionId: "allow", name: "Allow once", kind: "allow_once" },
        { optionId: "deny", name: "Reject", kind: "reject_once" },
      ],
    })
    const chosen = r.result?.outcome?.optionId
    update(s.id, { sessionUpdate: "tool_call_update", toolCallId: "t1", status: chosen === "allow" ? "completed" : "failed" })
    say(s.id, `permission ${chosen === "allow" ? "granted" : "refused"}\n`)
    return { stopReason: "end_turn" }
  }
  const m = text.match(/write ([\w.-]+\.txt)/)
  if (m) {
    update(s.id, { sessionUpdate: "tool_call", toolCallId: "w1", title: `Write ${m[1]}`, kind: "edit", status: "pending" })
    fs.writeFileSync(path.join(s.cwd, m[1]), `${m[1]}\n`)
    update(s.id, { sessionUpdate: "tool_call_update", toolCallId: "w1", status: "completed" })
    say(s.id, `wrote ${m[1]}\n`)
    return { stopReason: "end_turn" }
  }
  say(s.id, `you said: ${text} (model ${s.model}, ${s.history.length} prompts so far)\n`)
  return { stopReason: "end_turn" }
}

async function handle(msg) {
  const p = msg.params || {}
  switch (msg.method) {
    case "initialize":
      return { protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: "FakeAgent", version: "0.0.0" }, authMethods: [] }
    case "session/new": {
      const s = { id: `fake_${Date.now().toString(36)}`, cwd: p.cwd, model: "small", history: [] }
      save(s)
      return { sessionId: s.id, configOptions: [{ id: "model", category: "model", type: "select", currentValue: "small", options: [] }] }
    }
    case "session/load": {
      const s = load(p.sessionId)
      if (!s) throw { code: -32002, message: `no session ${p.sessionId}` }
      for (const h of s.history) update(s.id, { sessionUpdate: "user_message_chunk", content: { type: "text", text: h } })
      return { configOptions: [] }
    }
    case "session/set_config_option": {
      const s = load(p.sessionId)
      s.model = p.value
      save(s)
      return { configOptions: [] }
    }
    case "session/prompt":
      return prompt(p)
    default:
      throw { code: -32601, message: `unknown method ${msg.method}` }
  }
}

process.stdin.setEncoding("utf8")
process.stdin.on("data", (d) => {
  buf += d
  let i
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim()
    buf = buf.slice(i + 1)
    if (!line) continue
    const msg = JSON.parse(line)
    if (msg.method === undefined && pending.has(msg.id)) {
      pending.get(msg.id)(msg)
      pending.delete(msg.id)
    } else if (msg.id !== undefined) {
      handle(msg).then(
        (result) => send({ id: msg.id, result }),
        (e) => send({ id: msg.id, error: { code: e.code || -32603, message: e.message || String(e) } }),
      )
    }
  }
})
process.stdin.on("end", () => process.exit(0))
