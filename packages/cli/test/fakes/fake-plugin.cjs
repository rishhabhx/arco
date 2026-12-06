// a stand-in for agents' plugin commands (claude, codex, agy), named fake-plugin-<agent>.cjs. each
// call is a line in FAKE_PLUGIN_LOG; installed plugins are kept per home (CLAUDE_CONFIG_DIR or
// CODEX_HOME, else FAKE_PLUGIN_HOME) in fake-plugins.json, and listed as each agent lists them.
// Claude's project scope writes .claude/settings.json where it runs; a plugin named needs-command
// is refused as one that installs by running a command, as Claude Code does without -y.
const fs = require("node:fs")
const path = require("node:path")

const agent = path.basename(__filename, ".cjs").replace(/^fake-plugin-/, "")
const args = process.argv.slice(2)
if (args.includes("--version")) {
  process.stdout.write("0.0.0 (stand-in)\n")
  process.exit(0)
}
const home = (agent === "claude" && process.env.CLAUDE_CONFIG_DIR) || (agent === "codex" && process.env.CODEX_HOME) || process.env.FAKE_PLUGIN_HOME
fs.appendFileSync(process.env.FAKE_PLUGIN_LOG, JSON.stringify({ agent, args, cwd: process.cwd(), home }) + "\n")
const stateFile = path.join(home, `fake-plugins-${agent}.json`)
const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf8")) : []
const save = () => {
  fs.mkdirSync(home, { recursive: true })
  fs.writeFileSync(stateFile, JSON.stringify(state))
}
const done = (value, code = 0) => {
  if (value !== undefined) process.stdout.write(JSON.stringify(value) + "\n")
  process.exit(code)
}
const opt = (name) => {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : null
}
if (args[0] !== "plugin") done({ error: "only plugin commands" }, 2)
const [, sub, ...rest] = args

if (agent === "claude") {
  if (sub === "install") {
    const name = rest[0]
    if (name === "needs-command") done({ error: "This plugin installs by running a command; it must be shown to a person and confirmed (-y)." }, 1)
    const id = `${name}@${path.basename(opt("--marketplace"))}`
    if (!state.some((p) => p.id === id)) state.push({ id, scope: opt("--scope"), enabled: true })
    save()
    if (opt("--scope") === "project") {
      fs.mkdirSync(".claude", { recursive: true })
      fs.writeFileSync(path.join(".claude", "settings.json"), JSON.stringify({ enabledPlugins: { [id]: true } }))
    }
    done({ ok: true, id })
  }
  if (sub === "list") done(state)
  if (sub === "uninstall") {
    const i = state.findIndex((p) => p.id === rest[0])
    if (i < 0) done({ error: "not installed" }, 1)
    state.splice(i, 1)
    save()
    done({ ok: true })
  }
}
if (agent === "codex") {
  if (sub === "marketplace" && rest[0] === "add") done({ name: "added", source: rest[1] })
  if (sub === "add") {
    if (!state.some((p) => p.id === rest[0])) state.push({ id: rest[0], enabled: true })
    save()
    done({ installed: rest[0] })
  }
  if (sub === "list") done({ plugins: state })
  if (sub === "remove") {
    const i = state.findIndex((p) => p.id === rest[0])
    if (i < 0) done({ error: "not installed" }, 1)
    state.splice(i, 1)
    save()
    done({ removed: rest[0] })
  }
}
if (agent === "agy") {
  if (sub === "install") {
    const name = path.basename(rest[0]).replace(/\.git$/, "")
    if (!state.some((p) => p.name === name)) state.push({ name, enabled: true })
    save()
    process.stdout.write(`Installed ${name}\n`)
    process.exit(0)
  }
  if (sub === "list") done(state)
  if (sub === "uninstall") {
    const i = state.findIndex((p) => p.name === rest[0])
    if (i < 0) process.exit(1)
    state.splice(i, 1)
    save()
    process.exit(0)
  }
}
done({ error: `unknown: ${args.join(" ")}` }, 2)
