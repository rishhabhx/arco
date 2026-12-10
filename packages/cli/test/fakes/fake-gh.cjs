// a stand-in for GitHub's gh in tests: it answers from a JSON file the test writes (FAKE_GH_STATE):
//   { "user": "me", "prs": { "<branch>": <gh pr view JSON> }, "lines": { "<number>": [<review comment>] } }
// gh pr view <branch> --json …   the branch's PR, or "no pull requests found" (exit 1). "<folder>:<branch>" is the
//                                PR of the branch in a checkout in that folder (one branch in several repositories).
// gh api user --jq .login        the signed-in user
// gh api repos/{owner}/{repo}/pulls/<n>/comments   its line comments
// gh run view <run> --log-failed [--job <job>]   state.logs["<run>"] or state.logs["<run>/<job>"]
// gh run rerun <run> --failed    ok (the call is logged)
// gh pr merge <n> --<method> --match-head-commit <sha> [--auto]   fails unless sha is that PR's headRefOid; marks it
//                                MERGED (OPEN with auto-merge on, with --auto)
// gh pr update-branch <n> [--rebase]   moves that PR's headRefOid to "<old>-updated"
// gh repo view --json …          state.repo, else squash allowed
// gh issue list --json … --state <s> [--search <q>]   state.issues (matching state; title containing the search)
// gh issue view <n> --json …     that issue from state.issues, or "Could not resolve" (exit 1)
// state.noRemote: every pr and issue command fails as gh does in a repository with no GitHub remote.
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
if (state.noRemote && (args[0] === "pr" || args[0] === "issue")) {
  process.stderr.write("no git remotes found\n")
  process.exit(1)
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
const save = () => fs.writeFileSync(file, JSON.stringify(state))
const byNumber = (n) => Object.values(state.prs ?? {}).filter((p) => String(p.number) === String(n))
if (args[0] === "run" && args[1] === "view") {
  const job = args.includes("--job") ? args[args.indexOf("--job") + 1] : null
  const log = state.logs?.[job ? `${args[2]}/${job}` : args[2]] ?? state.logs?.[args[2]]
  if (log === undefined) {
    process.stderr.write(`run ${args[2]} not found\n`)
    process.exit(1)
  }
  process.stdout.write(log + "\n")
  process.exit(0)
}
if (args[0] === "run" && args[1] === "rerun") process.exit(0)
if (args[0] === "repo" && args[1] === "view") {
  process.stdout.write(JSON.stringify(state.repo ?? { squashMergeAllowed: true, mergeCommitAllowed: true }) + "\n")
  process.exit(0)
}
if (args[0] === "pr" && args[1] === "merge") {
  const sha = args[args.indexOf("--match-head-commit") + 1]
  const prs = byNumber(args[2])
  if (!prs.length || prs[0].headRefOid !== sha) {
    process.stderr.write("GraphQL: Head branch was modified. Review and try the merge again.\n")
    process.exit(1)
  }
  for (const p of prs) {
    if (args.includes("--auto")) p.autoMergeRequest = { enabledAt: "now" }
    else p.state = "MERGED"
  }
  save()
  process.exit(0)
}
if (args[0] === "pr" && args[1] === "update-branch") {
  for (const p of byNumber(args[2])) p.headRefOid = `${p.headRefOid}-updated`
  save()
  process.exit(0)
}
if (args[0] === "issue" && args[1] === "list") {
  const want = args.includes("--state") ? args[args.indexOf("--state") + 1] : "open"
  const q = args.includes("--search") ? args[args.indexOf("--search") + 1].toLowerCase() : ""
  const list = (state.issues ?? []).filter(
    (i) => (want === "all" || i.state.toLowerCase() === want) && (!q || i.title.toLowerCase().includes(q)),
  )
  process.stdout.write(JSON.stringify(list) + "\n")
  process.exit(0)
}
if (args[0] === "issue" && args[1] === "view") {
  const issue = (state.issues ?? []).find((i) => String(i.number) === args[2])
  if (!issue) {
    process.stderr.write(`GraphQL: Could not resolve to an issue or pull request with the number of ${args[2]}.\n`)
    process.exit(1)
  }
  process.stdout.write(JSON.stringify(issue) + "\n")
  process.exit(0)
}
process.stderr.write(`fake gh: unsupported ${args.join(" ")}\n`)
process.exit(2)
