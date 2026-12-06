/**
 * agent plugins (bundles of skills, MCP servers, hooks, agents and commands), installed through each
 * agent's own plugin command, for its own login and each of arco's accounts on it:
 *
 *   Claude Code   claude plugin install <plugin> --marketplace <source> --scope user|project
 *   Codex         codex plugin marketplace add <source>; codex plugin add <plugin>@<marketplace>
 *   Antigravity   agy plugin install <repository URL>
 *   Grok Build    grok plugin install <repository URL> --trust
 *
 * a source is a repository with the agents' plugin manifests (.claude-plugin/, .agents/plugins/,
 * .codex-plugin/, plugin.json, .grok-plugin/), read with a sparse fetch of only those; many ship one
 * for every agent. a plugin that installs by running a command of its own isn't accepted for the
 * user: the agent's refusal is reported as it is. OpenCode's plugins are npm packages, outside this.
 *
 * a project lists the plugins its team uses in arco.toml ([[plugins]]); `arco plugins sync` installs
 * them on another machine. for Claude Code a project install also goes in .claude/settings.json, so
 * Claude Code users without arco are offered it too.
 */
import path from "node:path"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { ArcoError } from "../protocol.ts"
import { paths } from "../platform/paths.ts"
import { parseSkillSource, type SkillSource } from "./skillsource.ts"
import { resolveArgv } from "../agents/adapters.ts"
import * as G from "../git/git.ts"
import { capture } from "../platform/capture.ts"

export type PluginAgent = "claude" | "codex" | "antigravity" | "grok"
export const PLUGIN_AGENTS: PluginAgent[] = ["claude", "codex", "antigravity", "grok"]
const BINARY: Record<PluginAgent, string> = { claude: "claude", codex: "codex", antigravity: "agy", grok: "grok" }

export interface PluginSourceInfo {
  source: string
  /** what the agents clone. */
  url: string
  /** the plugins it offers. */
  plugins: string[]
  /** the agents it has a manifest for, with the marketplace name each knows it by (null: a single plugin). */
  agents: Partial<Record<PluginAgent, { marketplace: string | null }>>
}

function readJson(file: string): any {
  try {
    return JSON.parse(readFileSync(file, "utf8"))
  } catch {
    return null
  }
}

/** what a plugin repository offers each agent, from its manifests. */
export function readPluginManifests(dir: string): Omit<PluginSourceInfo, "source" | "url"> {
  const at = (...p: string[]) => path.join(dir, ...p)
  const plugins = new Set<string>()
  const agents: PluginSourceInfo["agents"] = {}
  const names = (m: any) =>
    Array.isArray(m?.plugins) ? m.plugins.map((p: any) => String(p?.name ?? "")).filter(Boolean) : []
  const claudeMkt = readJson(at(".claude-plugin", "marketplace.json"))
  const claudeOne = readJson(at(".claude-plugin", "plugin.json"))
  if (claudeMkt?.name) {
    agents.claude = { marketplace: String(claudeMkt.name) }
    for (const n of names(claudeMkt)) plugins.add(n)
  } else if (claudeOne?.name) {
    agents.claude = { marketplace: null }
    plugins.add(String(claudeOne.name))
  }
  // Codex: its own marketplace, else the Claude one (which it also reads).
  const codexMkt = readJson(at(".agents", "plugins", "marketplace.json"))
  if (codexMkt?.name) {
    agents.codex = { marketplace: String(codexMkt.name) }
    for (const n of names(codexMkt)) plugins.add(n)
  } else if (claudeMkt?.name) agents.codex = { marketplace: String(claudeMkt.name) }
  // Antigravity: a plugin.json at the root (Agent Plugins) or in .antigravity-plugin/.
  const agy = readJson(at(".antigravity-plugin", "plugin.json")) ?? readJson(at("plugin.json"))
  if (agy?.name) {
    agents.antigravity = { marketplace: null }
    plugins.add(String(agy.name))
  }
  // Grok: its own marketplace, or Claude's, which it reads too.
  const grokMkt = readJson(at(".grok-plugin", "marketplace.json"))
  if (grokMkt?.name) {
    agents.grok = { marketplace: String(grokMkt.name) }
    for (const n of names(grokMkt)) plugins.add(n)
  } else if (agents.claude) agents.grok = { ...agents.claude }
  return { plugins: [...plugins].sort(), agents }
}

/** a plugin repository's manifests, fetched sparsely (or read from a local folder). */
export async function inspectPluginSource(spec: string, cwd: string): Promise<PluginSourceInfo> {
  const src: SkillSource = parseSkillSource(spec, cwd)
  if (src.type === "local") return { source: src.source, url: src.url, ...readPluginManifests(src.url) }
  const cache = path.join(paths.home, "cache")
  mkdirSync(cache, { recursive: true })
  const tmp = mkdtempSync(path.join(cache, "plugin-src-"))
  try {
    const dir = path.join(tmp, "repo")
    const clone = await G.git(
      [
        "clone",
        "--quiet",
        "--config",
        "core.longpaths=true",
        "--depth",
        "1",
        "--filter=blob:none",
        "--no-checkout",
        ...(src.ref ? ["--branch", src.ref] : []),
        src.url,
        dir,
      ],
      { cwd: tmp, allowFail: true },
    )
    if (clone.code !== 0)
      throw new ArcoError("fetch_failed", `Couldn't fetch ${src.source}: ${clone.stderr.trim().split("\n").pop()}`)
    await G.git(
      [
        "sparse-checkout",
        "set",
        "--no-cone",
        "/.claude-plugin/",
        "/.agents/plugins/",
        "/.codex-plugin/",
        "/.antigravity-plugin/",
        "/.grok-plugin/",
        "/plugin.json",
      ],
      { cwd: dir },
    )
    await G.git(["checkout", "--quiet"], { cwd: dir })
    // what the agents clone: a github.com URL for a GitHub repository.
    const url =
      src.type === "github" && !process.env.ARCO_GITHUB_ORIGIN ? `https://github.com/${src.ownerRepo}` : src.url
    return { source: src.source, url, ...readPluginManifests(dir) }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------- running the agents' commands

export interface Home {
  /** the arco account; null for the agent's own login. */
  account: string | null
  /** variables that point the agent at the account's profile. */
  env: Record<string, string>
}

async function runAgent(
  argv: string[],
  env: Record<string, string>,
  cwd: string,
  timeoutMs = 180_000,
): Promise<{ code: number; out: string; err: string }> {
  let resolved: string[]
  try {
    resolved = resolveArgv(argv)
  } catch (e) {
    return { code: 127, out: "", err: (e as Error).message }
  }
  const r = await capture(resolved, { cwd, env: { ...process.env, ...env }, timeoutMs })
  return { code: r.code, out: r.out, err: r.err }
}

const lastLine = (s: string) => s.trim().split(/\r?\n/).filter(Boolean).pop() ?? ""

/** the last JSON document a command printed, or null. */
function jsonOut(out: string): any {
  try {
    return JSON.parse(out.trim())
  } catch {}
  try {
    return JSON.parse(lastLine(out))
  } catch {
    return null
  }
}

export interface PluginResult {
  agent: PluginAgent
  account: string | null
  ok: boolean
  detail: string
}

/** the commands that install `plugin` from `info` for one agent; null when it has no manifest for it. */
export function installCommands(
  agent: PluginAgent,
  info: PluginSourceInfo,
  plugin: string,
  scope: "user" | "project",
): string[][] | null {
  const a = info.agents[agent]
  if (!a) return null
  switch (agent) {
    case "claude":
      return [["claude", "plugin", "install", plugin, "--marketplace", info.source, "--scope", scope, "--json"]]
    case "codex":
      return a.marketplace
        ? [
            ["codex", "plugin", "marketplace", "add", info.source, "--json"],
            ["codex", "plugin", "add", `${plugin}@${a.marketplace}`, "--json"],
          ]
        : null
    case "antigravity":
      return [["agy", "plugin", "install", info.url]]
    case "grok":
      // one plugin: its repository, as such sources say to install it. a marketplace of several:
      // the marketplace, then the plugin by name.
      return info.plugins.length > 1 && a.marketplace
        ? [
            ["grok", "plugin", "marketplace", "add", info.source],
            ["grok", "plugin", "install", `${plugin}@${a.marketplace}`, "--trust"],
          ]
        : [["grok", "plugin", "install", info.url, "--trust"]]
  }
}

/** installs a plugin for one agent in one home (its own login or an account's profile). */
export async function installPlugin(
  agent: PluginAgent,
  home: Home,
  info: PluginSourceInfo,
  plugin: string,
  scope: "user" | "project",
  cwd: string,
): Promise<PluginResult> {
  const cmds = installCommands(agent, info, plugin, scope)
  if (!cmds) return { agent, account: home.account, ok: false, detail: `${info.source} has no plugin manifest for it` }
  for (const argv of cmds) {
    const r = await runAgent(argv, home.env, cwd)
    // a marketplace that's already there isn't a failure.
    if (r.code !== 0 && !(argv.includes("marketplace") && /already/i.test(r.out + r.err))) {
      const j = jsonOut(r.out)
      const why = j?.error ?? j?.message ?? (lastLine(r.err) || lastLine(r.out) || `exit ${r.code}`)
      return { agent, account: home.account, ok: false, detail: String(why).slice(0, 300) }
    }
  }
  return {
    agent,
    account: home.account,
    ok: true,
    detail:
      scope === "project" && agent === "claude"
        ? "installed, and offered to the project's Claude Code users"
        : "installed",
  }
}

export interface InstalledPlugin {
  id: string
  enabled: boolean | null
  scope: string | null
}

/** the plugins an agent has in one home, from its own list; null when it can't say. */
export async function listPlugins(
  agent: PluginAgent,
  home: Home,
  cwd: string,
): Promise<{ plugins: InstalledPlugin[] | null; error: string | null }> {
  const argv = [BINARY[agent], "plugin", "list", "--json"]
  const r = await runAgent(argv, home.env, cwd, 60_000)
  if (r.code !== 0)
    return { plugins: null, error: (lastLine(r.err) || lastLine(r.out) || `exit ${r.code}`).slice(0, 200) }
  const j = jsonOut(r.out)
  const list: any[] = Array.isArray(j)
    ? j
    : Array.isArray(j?.plugins)
      ? j.plugins
      : Array.isArray(j?.installed)
        ? j.installed
        : []
  if (!j) return { plugins: null, error: "its list wasn't JSON" }
  return {
    plugins: list
      .map((p) => ({
        id: String(p?.id ?? p?.name ?? p?.selector ?? ""),
        enabled: typeof p?.enabled === "boolean" ? p.enabled : null,
        scope: typeof p?.scope === "string" ? p.scope : null,
      }))
      .filter((p) => p.id),
    error: null,
  }
}

/** uninstalls a plugin (by name, or name@marketplace) for one agent in one home. */
export async function removePlugin(agent: PluginAgent, home: Home, name: string, cwd: string): Promise<PluginResult> {
  const listed = await listPlugins(agent, home, cwd)
  const match = listed.plugins?.find((p) => p.id === name || p.id.split("@")[0] === name)
  if (listed.plugins && !match) return { agent, account: home.account, ok: false, detail: "not installed" }
  const id = match?.id ?? name
  const argv =
    agent === "claude"
      ? ["claude", "plugin", "uninstall", id, "--json"]
      : agent === "codex"
        ? ["codex", "plugin", "remove", id, "--json"]
        : [BINARY[agent], "plugin", "uninstall", id.split("@")[0]!]
  const r = await runAgent(argv, home.env, cwd)
  return {
    agent,
    account: home.account,
    ok: r.code === 0,
    detail: r.code === 0 ? "removed" : (lastLine(r.err) || lastLine(r.out) || `exit ${r.code}`).slice(0, 300),
  }
}

// ---------------------------------------------------------------- the project's list (arco.toml)

export interface ProjectPlugin {
  source: string
  plugin: string
  agents?: string[]
}

const blockRe = /^\s*\[\[\s*plugins\s*\]\]\s*$/

/** adds a [[plugins]] entry to arco.toml (the rest of the file as it was), unless it's there. */
export function addProjectPlugin(root: string, entry: ProjectPlugin, existing: ProjectPlugin[]): boolean {
  if (existing.some((e) => e.source.toLowerCase() === entry.source.toLowerCase() && e.plugin === entry.plugin))
    return false
  const file = path.join(root, "arco.toml")
  const text = existsSync(file) ? readFileSync(file, "utf8") : ""
  const block = [
    "[[plugins]]",
    `source = ${JSON.stringify(entry.source)}`,
    `plugin = ${JSON.stringify(entry.plugin)}`,
    ...(entry.agents?.length ? [`agents = [${entry.agents.map((a) => JSON.stringify(a)).join(", ")}]`] : []),
  ].join("\n")
  writeFileSync(file, `${text}${text && !text.endsWith("\n") ? "\n" : ""}${text ? "\n" : ""}${block}\n`)
  return true
}

/** takes a plugin's [[plugins]] entry out of arco.toml, the rest of the file as it was. */
export function removeProjectPlugin(root: string, name: string): boolean {
  const file = path.join(root, "arco.toml")
  if (!existsSync(file)) return false
  const lines = readFileSync(file, "utf8").split(/\r?\n/)
  const out: string[] = []
  let removed = false
  for (let i = 0; i < lines.length; i++) {
    if (!blockRe.test(lines[i]!)) {
      out.push(lines[i]!)
      continue
    }
    let end = i + 1
    while (end < lines.length && !/^\s*\[/.test(lines[end]!)) end++
    const body = lines.slice(i, end).join("\n")
    if (new RegExp(`^\\s*plugin\\s*=\\s*"${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"\\s*$`, "m").test(body)) {
      removed = true
      while (out.length && !out[out.length - 1]!.trim()) out.pop()
      i = end - 1
      continue
    }
    out.push(lines[i]!)
  }
  if (removed) writeFileSync(file, out.join("\n").replace(/\n*$/, "\n"))
  return removed
}
