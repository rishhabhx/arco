/**
 * Agent plugins through each agent's own plugin command: what a source offers (its manifests), which
 * commands arco runs for which agent and account, the project's list in arco.toml, and sync on
 * another machine. The agents are stand-ins (fake-plugin.cjs) that keep what's installed.
 */
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test"
import path from "node:path"
import os from "node:os"
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { readPluginManifests } from "../../core/src/plugins.ts"
import { removeWhenFree } from "../../core/test/support/cleanup.ts"
import { envWithBin } from "./env.ts"

const MAIN = path.resolve(import.meta.dir, "../src/main.ts")
const tmp = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "arco-plugins-")))
const win = process.platform === "win32"
const gh = path.join(tmp, "gh")
const proj = path.join(tmp, "proj")
const fakeBin = path.join(tmp, "bin")
const log = path.join(tmp, "plugin-calls.jsonl")

const env: Record<string, string> = {
  ...envWithBin(fakeBin),
  ARCO_HOME: path.join(tmp, "home"),
  ARCO_SOCKET: win ? `\\\\.\\pipe\\arco-plugins-${process.pid}` : path.join(tmp, "s.sock"),
  ARCO_SELF: JSON.stringify([process.execPath, MAIN]),
  ARCO_WATCH: "0",
  ARCO_AGENTS_DIR: path.join(tmp, "agents"),
  ARCO_GEMINI_HOME: path.join(tmp, "gemini"),
  ARCO_GITHUB_ORIGIN: `file://${win ? "/" : ""}${gh.split(path.sep).join("/")}`,
  CLAUDE_CONFIG_DIR: path.join(tmp, "claude"),
  CODEX_HOME: path.join(tmp, "codex"),
  GROK_HOME: path.join(tmp, "grok"),
  XDG_STATE_HOME: "",
  FAKE_PLUGIN_LOG: log,
  FAKE_PLUGIN_HOME: path.join(tmp, "agy-home"),
  // Only the stand-ins: an agent installed on this machine (found through the registry PATH) is not.
  ARCO_FRESH_PATH: "0",
}
delete env.ARCO_SESSION_ID

async function run(args: string[], cwd = proj) {
  const p = Bun.spawn([process.execPath, MAIN, ...args, "--json"], {
    env,
    cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  })
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  return {
    code,
    out: out.trim() ? JSON.parse(out) : null,
    err: err.trim() ? JSON.parse(err.trim().split("\n").pop()!) : null,
  }
}
async function arco(args: string[], cwd = proj) {
  const r = await run(args, cwd)
  if (r.code !== 0) throw new Error(`arco ${args.join(" ")} exited ${r.code}: ${JSON.stringify(r.err)}`)
  return r.out
}
function git(cwd: string, ...args: string[]) {
  const r = Bun.spawnSync(["git", "-c", "user.email=t@e", "-c", "user.name=t", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  })
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`)
}
function write(file: string, value: unknown) {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value))
}
/** A "GitHub" repository of plugin manifests. */
function repo(ownerRepo: string, files: Record<string, unknown>) {
  const work = path.join(tmp, "work", ownerRepo)
  for (const [f, v] of Object.entries(files)) write(path.join(work, f), v)
  git(work, "init", "-q", "-b", "main")
  git(work, "add", "-A")
  git(work, "commit", "-q", "-m", "plugins")
  mkdirSync(path.join(gh, path.dirname(ownerRepo)), { recursive: true })
  git(tmp, "clone", "-q", "--bare", work, path.join(gh, `${ownerRepo}.git`))
  return work
}
const calls = () =>
  existsSync(log)
    ? readFileSync(log, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : []
let profile = ""

beforeAll(async () => {
  // One plugin with a manifest for every agent, as the big ones ship.
  repo("webco/guidance", {
    ".claude-plugin/marketplace.json": {
      name: "webco",
      owner: { name: "Web Co" },
      plugins: [{ name: "web-guidance", source: "./" }],
    },
    ".claude-plugin/plugin.json": { name: "web-guidance" },
    ".agents/plugins/marketplace.json": { name: "webco", plugins: [{ name: "web-guidance", source: "./" }] },
    "plugin.json": { name: "web-guidance" },
    "skills/web/SKILL.md": "---\nname: web\ndescription: Web advice.\n---\n",
  })
  repo("acme/plugins", {
    ".claude-plugin/marketplace.json": {
      name: "acme",
      owner: { name: "Acme" },
      plugins: [
        { name: "lint", source: "./lint" },
        { name: "deploy", source: "./deploy" },
      ],
    },
  })
  repo("risky/tool", {
    ".claude-plugin/marketplace.json": {
      name: "risky",
      owner: { name: "Risky" },
      plugins: [{ name: "needs-command", source: { source: "command" } }],
    },
  })
  mkdirSync(proj, { recursive: true })
  git(proj, "init", "-q", "-b", "main")
  git(proj, "commit", "-q", "--allow-empty", "-m", "init")
  mkdirSync(fakeBin, { recursive: true })
  for (const agent of ["claude", "codex", "agy"]) {
    const script = path.join(fakeBin, `fake-plugin-${agent}.cjs`)
    copyFileSync(path.join(import.meta.dir, "fakes", "fake-plugin.cjs"), script)
    if (win)
      writeFileSync(path.join(fakeBin, `${agent}.cmd`), `@ECHO off\r\nnode "%dp0%\\fake-plugin-${agent}.cjs" %*\r\n`)
    else {
      writeFileSync(path.join(fakeBin, agent), `#!/bin/sh\nexec node "${script}" "$@"\n`)
      chmodSync(path.join(fakeBin, agent), 0o755)
    }
  }
  profile = (await arco(["account", "add", "claude", "work"])).account.profileDir
}, 30000)

afterAll(async () => {
  await run(["daemon", "stop"])
  await Bun.sleep(400)
  await removeWhenFree(tmp)
}, 30000)

setDefaultTimeout(60_000)

test("a source's manifests say which agents can install which plugins, under which marketplace", () => {
  expect(readPluginManifests(path.join(tmp, "work", "webco", "guidance"))).toEqual({
    plugins: ["web-guidance"],
    agents: {
      claude: { marketplace: "webco" },
      codex: { marketplace: "webco" },
      antigravity: { marketplace: null },
      grok: { marketplace: "webco" },
    },
  })
  // Codex and Grok read Claude's marketplace when they have none of their own.
  expect(readPluginManifests(path.join(tmp, "work", "acme", "plugins")).agents).toEqual({
    claude: { marketplace: "acme" },
    codex: { marketplace: "acme" },
    grok: { marketplace: "acme" },
  })
})

test("a plugin installs through each agent's own command, for its login and every account", async () => {
  const vague = await run(["plugins", "add", "acme/plugins"])
  expect([vague.code, vague.err.reason]).toEqual([1, "choose_plugin"])
  expect(vague.err.next).toBe("arco plugins add acme/plugins --plugin deploy")

  const r = await arco(["plugins", "add", "webco/guidance"])
  expect(r.plugin).toBe("web-guidance")
  // Grok isn't installed here: it isn't tried.
  expect(r.results.map((x: any) => [x.agent, x.account, x.ok])).toEqual([
    ["claude", null, true],
    ["claude", "claude:work", true],
    ["codex", null, true],
    ["antigravity", null, true],
  ])
  const c = calls()
  const claude = c.filter((x) => x.agent === "claude" && x.args[1] === "install")
  expect(claude.map((x) => x.args)).toEqual([
    ["plugin", "install", "web-guidance", "--marketplace", "webco/guidance", "--scope", "user", "--json"],
    ["plugin", "install", "web-guidance", "--marketplace", "webco/guidance", "--scope", "user", "--json"],
  ])
  // The account's install went to its own profile.
  expect(claude.map((x) => x.home)).toEqual([path.join(tmp, "claude"), profile])
  expect(c.filter((x) => x.agent === "codex").map((x) => x.args.slice(1))).toEqual([
    ["marketplace", "add", "webco/guidance", "--json"],
    ["add", "web-guidance@webco", "--json"],
  ])
  expect(c.find((x) => x.agent === "agy")!.args.slice(0, 2)).toEqual(["plugin", "install"])

  const ls = await arco(["plugins", "ls"])
  const homes = Object.fromEntries(
    ls.agents
      .filter((a: any) => a.installed)
      .flatMap((a: any) =>
        a.homes.map((h: any) => [`${a.agent}${h.account ? `/${h.account}` : ""}`, h.plugins.map((p: any) => p.id)]),
      ),
  )
  expect(homes).toEqual({
    claude: ["web-guidance@guidance"],
    "claude/claude:work": ["web-guidance@guidance"],
    codex: ["web-guidance@webco"],
    antigravity: ["guidance"],
  })
  expect(ls.agents.find((a: any) => a.agent === "grok")).toMatchObject({ installed: false })
})

test("a plugin that installs by running a command isn't accepted for you: the agent's refusal is reported", async () => {
  const r = await run(["plugins", "add", "risky/tool", "--agent", "claude"])
  expect([r.code, r.err.reason]).toEqual([1, "not_installed"])
  expect(r.err.message).toContain("installs by running a command")
})

test("--project records the plugin for the team in arco.toml (and Claude's project settings); sync installs it elsewhere", async () => {
  writeFileSync(path.join(proj, "arco.toml"), '# Team settings\n[review]\nagent = "auto"\n')
  const r = await arco(["plugins", "add", "webco/guidance", "--agent", "claude", "--project"])
  expect(r.recorded).toBe(true)
  expect(readFileSync(path.join(proj, "arco.toml"), "utf8")).toBe(
    '# Team settings\n[review]\nagent = "auto"\n\n[[plugins]]\nsource = "webco/guidance"\nplugin = "web-guidance"\nagents = ["claude"]\n',
  )
  // Claude Code's own login gets it in the project's settings, run in the project.
  const projectInstall = calls().filter((x) => x.agent === "claude" && x.args.includes("project"))
  expect(projectInstall.map((x) => realpathSync(x.cwd))).toEqual([realpathSync(proj)])
  expect(JSON.parse(readFileSync(path.join(proj, ".claude", "settings.json"), "utf8")).enabledPlugins).toEqual({
    "web-guidance@guidance": true,
  })
  expect((await arco(["plugins", "add", "webco/guidance", "--agent", "claude", "--project"])).recorded).toBe(false)

  // Another machine: nothing installed yet.
  rmSync(path.join(tmp, "claude", "fake-plugins-claude.json"), { force: true })
  rmSync(path.join(profile, "fake-plugins-claude.json"), { force: true })
  const synced = await arco(["plugins", "sync"])
  expect(synced.results.map((x: any) => [x.plugin, x.agent, x.account, x.ok])).toEqual([
    ["web-guidance", "claude", null, true],
    ["web-guidance", "claude", "claude:work", true],
  ])
  expect((await arco(["plugins", "sync"])).results).toEqual([])

  const rm = await arco(["plugins", "rm", "web-guidance", "--agent", "claude", "--project"])
  expect(rm.unrecorded).toBe(true)
  expect(rm.results.map((x: any) => [x.account, x.ok])).toEqual([
    [null, true],
    ["claude:work", true],
  ])
  expect(readFileSync(path.join(proj, "arco.toml"), "utf8")).toBe('# Team settings\n[review]\nagent = "auto"\n')
})
