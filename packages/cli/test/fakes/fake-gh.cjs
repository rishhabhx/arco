// a stand-in for GitHub's gh in tests: it answers from a JSON file the test writes (FAKE_GH_STATE):
//   { "user": "me", "prs": { "<branch>": <gh pr view JSON> }, "lines": { "<number>": [<review comment>] } }
// gh pr view <branch> --json …   the branch's PR, or "no pull requests found" (exit 1). "<folder>:<branch>" is the
//                                PR of the branch in a checkout in that folder (one branch in several repositories).
// gh api user --jq .login        the signed-in user
// gh api repos/{owner}/{repo}/pulls/<n>/comments   its line comments
// every call is appended to FAKE_GH_STATE + ".calls".
const fs = require("node:fs")
const path = require("node:path")
const args = process.argv.slice(2)
const file = process.env.FAKE_GH_STATE
fs.appendFileSync(file + ".calls", JSON.stringify(args) + "\n")
const state = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {}
if (args[0] === "--version") {
  process.stdout.write("gh version 0.0.0 (stand-in)\n")
  process.exit(0)
}
if (args[0] === "pr" && args[1] === "view") {
  const pr = state.prs?.[`${path.basename(process.cwd())}:${args[2]}`] ?? state.prs?.[args[2]]
  if (!pr) {
    process.stderr.write(`no pull requests found for branch "${args[2]}"\n`)
    process.exit(1)
  }
  process.stdout.write(JSON.stringify(pr) + "\n")
  process.exit(0)
}
if (args[0] === "api" && args[1] === "user") {
  process.stdout.write((state.user ?? "me") + "\n")
  process.exit(0)
}
const m = args[0] === "api" ? /pulls\/(\d+)\/comments/.exec(args[1] ?? "") : null
if (m) {
  process.stdout.write(JSON.stringify(state.lines?.[m[1]] ?? []) + "\n")
  process.exit(0)
}
process.stderr.write(`fake gh: unsupported ${args.join(" ")}\n`)
process.exit(2)
