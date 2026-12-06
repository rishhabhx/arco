// a stand-in agent that only says how it was started: its arguments and the variables that point an
// agent at a gateway, one JSON line in FAKE_LAUNCH_LOG. copies are named fake-launch-<agent>.cjs, so
// it knows which agent it stands in for. it then waits, as an agent at its prompt would.
const fs = require("node:fs")
const path = require("node:path")

const agent = path.basename(__filename, ".cjs").replace(/^fake-launch-/, "")
const args = process.argv.slice(2)
if (args.includes("--version")) {
  process.stdout.write("0.0.0 (stand-in)\n")
  process.exit(0)
}
const NAMES = [
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY",
  "AI_GATEWAY_API_KEY",
  "OPENROUTER_API_KEY",
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "XDG_DATA_HOME",
  "OPENCODE_CONFIG_CONTENT",
]
const env = {}
// a variable set to "" is there, and says so (null: not set at all).
for (const n of NAMES) env[n] = n in process.env ? process.env[n] : null
fs.appendFileSync(process.env.FAKE_LAUNCH_LOG, JSON.stringify({ agent, args, env, session: process.env.ARCO_SESSION_ID ?? null }) + "\n")
process.stdout.write(`${agent} stand-in ready\r\n`)
setInterval(() => {}, 1000)
