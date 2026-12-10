// a stand-in for Tailscale's CLI in tests, answering from FAKE_TAILSCALE_STATE (JSON):
//   { "status": <tailscale status --json>, "serveFails": "message" }
// tailscale status --json        state.status
// tailscale serve --bg --https=443 <target>   ok (or fails with serveFails); the target is kept in state.serving
// tailscale serve --https=443 off            clears state.serving
// every call is appended to FAKE_TAILSCALE_STATE + ".calls".
const fs = require("node:fs")
const args = process.argv.slice(2)
const file = process.env.FAKE_TAILSCALE_STATE
fs.appendFileSync(file + ".calls", JSON.stringify(args) + "\n")
const state = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {}
const save = () => fs.writeFileSync(file, JSON.stringify(state))
if (args[0] === "status" && args[1] === "--json") {
  process.stdout.write(JSON.stringify(state.status ?? {}) + "\n")
  process.exit(0)
}
if (args[0] === "serve" && args.includes("off")) {
  delete state.serving
  save()
  process.exit(0)
}
if (args[0] === "serve" && args[1] === "--bg") {
  if (state.serveFails) {
    process.stderr.write(state.serveFails + "\n")
    process.exit(1)
  }
  state.serving = args[args.length - 1]
  save()
  process.stdout.write("Available within your tailnet\n")
  process.exit(0)
}
process.stderr.write(`fake tailscale: unknown ${args.join(" ")}\n`)
process.exit(2)
