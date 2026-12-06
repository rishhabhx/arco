/** Skills and plugins as the daemon manages them: scopes, catalogs, scouting and installs. */
import path from "node:path"
import type { Daemon } from "../daemon.ts"
import { log } from "./shared.ts"
import { ArcoError } from "../protocol.ts"
import { detectAgents } from "../agents/adapters.ts"
import { accountEnv } from "../accounts/accounts.ts"
import * as G from "../git/git.ts"
import { listSkills, type ScopeRef } from "../skills/skills.ts"
import { catalogList, catalogsExist, readIndex, refreshCatalogs, writeIndex } from "../skills/catalog.ts"
import { detectStack } from "../skills/stack.ts"
import {
  type inspectPluginSource,
  installPlugin,
  listPlugins,
  PLUGIN_AGENTS,
  type Home,
  type PluginAgent,
  type PluginResult,
} from "../skills/plugins.ts"
import { loadUserConfig } from "../platform/config.ts"
import { resolveTask } from "../accounts/profiles.ts"
import { refreshModelManifest } from "../accounts/manifest.ts"
import type { AgentKind, SessionInfo } from "../types.ts"
import { createSession } from "./processes.ts"

/**
 * Where skills go: the machine's, or the project of the repository `cwd` is in (its checkout's
 * root, so a worktree's skills are its own).
 */
export async function skillScope(d: Daemon, p: { global?: boolean; cwd?: string | null }): Promise<ScopeRef> {
  const claudeProfiles = d.store
    .listAccounts()
    .filter((a) => a.provider === "claude" && a.profileDir)
    .map((a) => ({ account: a.id, dir: a.profileDir! }))
  if (p.global) return { scope: "global", root: null, claudeProfiles }
  const root = p.cwd ? await G.worktreeRoot(p.cwd).catch(() => null) : null
  if (!root)
    throw new ArcoError(
      "not_in_project",
      `${p.cwd ?? "Here"} isn't in a git repository, where a project's skills live. --global works with the machine's skills.`,
      "arco skills ls --global",
    )
  return { scope: "project", root, claudeProfiles }
}

/** Reads the catalogs if they never were (a first search), and waits for a reading under way. */
export async function catalogsRead(d: Daemon) {
  if (d.refreshing) await d.refreshing.catch(() => {})
  if (!readIndex().refreshedAt) await refreshSkills(d, false)
}

export function refreshSkills(d: Daemon, force: boolean) {
  const run = refreshCatalogs({ force }).finally(() => {
    if (d.refreshing === run) d.refreshing = null
  })
  d.refreshing = run
  return run
}

export async function skillsTick(d: Daemon) {
  if (d.stopping) return
  // The model list, at most daily: models added since this release.
  if (Date.now() - d.modelsRefreshedAt > 23 * 3_600_000) {
    d.modelsRefreshedAt = Date.now()
    await refreshModelManifest().catch((e) => log("model list refresh failed", String((e as Error).message)))
  }
  const cfg = loadUserConfig().skills
  const index = readIndex()
  if (
    cfg.refresh &&
    catalogsExist() &&
    (!index.refreshedAt || Date.now() - index.refreshedAt > 23 * 3_600_000) &&
    !d.refreshing
  ) {
    await refreshSkills(d, false).catch((e) => log("skills refresh failed", String(e)))
  }
  if (cfg.scout === "weekly") {
    const last = (readIndex() as any).scouts ?? {}
    for (const pr of d.store.listProjects()) {
      if (Date.now() - Number(last[pr.path] ?? 0) < 7 * 24 * 3_600_000) continue
      await scoutSkills(d, pr.path, {}).catch((e) =>
        log(`scout for ${pr.path} not started`, String((e as Error).message)),
      )
    }
  }
}

/**
 * A read-only research agent that looks for skills and plugins for a project: what it's built
 * with, what it has, and what to recommend (with the command to add each), as its final message.
 * Its agent and model come from the research profile; Claude without a model there runs on haiku.
 */
export async function scoutSkills(
  d: Daemon,
  cwd: string,
  opts: { agent?: AgentKind; model?: string },
): Promise<SessionInfo> {
  const project = await skillScope(d, { cwd })
  const root = project.root!
  const signals = detectStack(root)
  const mine = listSkills(project).map((s) => s.name)
  const machine = listSkills(await skillScope(d, { global: true })).map((s) => s.name)
  const task = resolveTask("research", { agent: opts.agent, model: opts.model })
  const model = opts.model ?? task.model ?? (task.agent === "claude" ? "haiku" : undefined)
  const prompt = [
    `Find agent skills and plugins that would make coding agents better at this project (${path.basename(root)}).`,
    "",
    `What it's built with: ${signals.map((s) => `${s.topic} (${s.why})`).join(", ") || "nothing arco recognised; look at its files"}.`,
    `Skills it already has: ${mine.join(", ") || "none"}. On this machine: ${machine.join(", ") || "none"}.`,
    `Catalogs arco already reads: ${catalogList()
      .map((c) => c.source)
      .join(", ")}.`,
    "",
    "1. Search the web (skills.sh, GitHub, the vendors' docs) for Agent Skills (SKILL.md folders) and agent plugins (Claude Code, Codex, Antigravity, Grok) that fit this stack. Prefer official ones from the companies behind each technology, then widely used ones.",
    "2. Check that each one exists (its repository and SKILL.md or plugin manifest) and isn't one it already has.",
    "3. Don't install or change anything.",
    "",
    "End with at most 10 recommendations, best first, one per line: the skill or plugin, why it fits this project, and the command to add it (arco skills add <owner/repo> --skill <name>, or the agent's plugin install command).",
  ].join("\n")
  const s = await createSession(
    d,
    {
      agent: opts.agent,
      taskType: "research",
      model,
      cwd: root,
      worktree: false,
      title: `scout skills for ${path.basename(root)}`,
      prompt,
    },
    { meta: { role: "research", scout: true, askedAt: Date.now() } },
  )
  const index = readIndex() as any
  index.scouts = { ...(index.scouts ?? {}), [root]: Date.now() }
  writeIndex(index)
  return s
}

/** The scopes a check or update covers: --global, --project, or both (the project when in one). */
export async function skillScopes(d: Daemon, p: any): Promise<ScopeRef[]> {
  if (p?.global) return [await skillScope(d, { global: true })]
  if (p?.project) return [await skillScope(d, { cwd: p?.cwd })]
  const project = await skillScope(d, { cwd: p?.cwd }).catch(() => null)
  return [...(project ? [project] : []), await skillScope(d, { global: true })]
}

/** Where an agent keeps plugins: its own login, and each arco account's profile on it. */
export function pluginHomes(d: Daemon, agent: PluginAgent): Home[] {
  const homes: Home[] = [{ account: null, env: {} }]
  for (const a of d.store.listAccounts())
    if (a.provider === agent && a.profileDir) homes.push({ account: a.id, env: accountEnv(a) })
  return homes
}

export function pluginAgents(asked: string[] | null): PluginAgent[] {
  if (!asked?.length) return PLUGIN_AGENTS
  const bad = asked.filter((a) => !PLUGIN_AGENTS.includes(a as PluginAgent))
  if (bad.length)
    throw new ArcoError(
      "invalid_arguments",
      `--agent takes ${PLUGIN_AGENTS.join(", ")} for plugins (not ${bad.join(", ")}).`,
    )
  return asked as PluginAgent[]
}

/** The plugin to install from a source: its only one, or the one named. */
export function pickPlugin(info: { source: string; plugins: string[] }, asked: string | null, spec: string): string {
  if (!info.plugins.length)
    throw new ArcoError(
      "no_plugins",
      `${info.source} has no plugin manifest (.claude-plugin/, .agents/plugins/, plugin.json, .grok-plugin/).`,
    )
  if (asked) {
    if (!info.plugins.includes(asked))
      throw new ArcoError("not_found", `${info.source} has no plugin ${asked}. It has: ${info.plugins.join(", ")}.`)
    return asked
  }
  if (info.plugins.length > 1)
    throw new ArcoError(
      "choose_plugin",
      `${info.source} has ${info.plugins.length} plugins: ${info.plugins.join(", ")}. Name one with --plugin.`,
      `arco plugins add ${spec} --plugin ${info.plugins[0]}`,
    )
  return info.plugins[0]!
}

/**
 * Installs a plugin for the agents asked (else every installed one it has a manifest for), in each
 * of their homes. For a project, Claude Code's own login gets it in the project's settings too.
 * With `missingOnly`, homes that have it already are left alone.
 */
export async function installPlugins(
  d: Daemon,
  info: Awaited<ReturnType<typeof inspectPluginSource>>,
  plugin: string,
  asked: string[] | null,
  project: boolean,
  cwd: string,
  missingOnly = false,
): Promise<PluginResult[]> {
  const installed = await detectAgents()
  const results: PluginResult[] = []
  for (const agent of pluginAgents(asked)) {
    if (!info.agents[agent]) {
      if (asked?.length)
        results.push({ agent, account: null, ok: false, detail: `${info.source} has no plugin manifest for it` })
      continue
    }
    if (!installed[agent].installed) {
      if (asked?.length) results.push({ agent, account: null, ok: false, detail: "not installed here" })
      continue
    }
    for (const h of pluginHomes(d, agent)) {
      if (missingOnly) {
        const have = await listPlugins(agent, h, cwd)
        if (have.plugins?.some((x) => x.id === plugin || x.id.split("@")[0] === plugin)) continue
      }
      results.push(
        await installPlugin(
          agent,
          h,
          info,
          plugin,
          project && agent === "claude" && !h.account ? "project" : "user",
          cwd,
        ),
      )
    }
  }
  return results
}
