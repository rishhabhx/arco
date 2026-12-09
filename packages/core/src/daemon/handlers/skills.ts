/** the daemon's requests about skills, plugins, agent configuration and agent hooks. */
import { writeFileSync, rmSync } from "node:fs"
import type { Daemon } from "../../daemon.ts"
import { type Handler, globalSetup, grokKeepFile } from "../shared.ts"
import { hookCommand, paths, selfCommand } from "../../platform/paths.ts"
import { ArcoError } from "../../protocol.ts"
import { detectAgents } from "../../agents/adapters.ts"
import { codexHome, codexHooksTrust } from "../../agents/codexhooks.ts"
import {
  installOutside,
  isOutsideAgent,
  OUTSIDE_AGENTS,
  outsideStatus,
  uninstallOutside,
  type OutsideAgent,
} from "../../agents/outside.ts"
import * as G from "../../git/git.ts"
import {
  developerMode,
  linkKind,
  listSkills,
  openDeveloperSettings,
  removeSkill,
  repairProjectLinks,
} from "../../skills/skills.ts"
import { addSkills, checkSkills, inspectSource, restoreSkills, updateSkills } from "../../skills/skillops.ts"
import {
  catalogList,
  catalogNews,
  readIndex,
  refreshCatalogs,
  searchSkills,
  suggestSkills,
  writeIndex,
} from "../../skills/catalog.ts"
import { detectStack } from "../../skills/stack.ts"
import { parseSkillSource } from "../../skills/skillsource.ts"
import {
  addProjectPlugin,
  inspectPluginSource,
  listPlugins,
  PLUGIN_AGENTS,
  removePlugin,
  removeProjectPlugin,
  type PluginAgent,
  type PluginResult,
} from "../../skills/plugins.ts"
import { saveSkills, loadRepoConfig, loadUserConfig } from "../../platform/config.ts"
import { hookStatus, installHooks, uninstallHooks } from "../../agents/hooks.ts"
import { claudeAccounts, codexAccounts } from "../accounts.ts"
import {
  catalogsRead,
  installPlugins,
  pickPlugin,
  pluginAgents,
  pluginHomes,
  refreshSkills,
  scoutSkills,
  skillScope,
  skillScopes,
} from "../skills.ts"
import { reviewCodexHooks } from "../hooks.ts"
import type { AgentKind } from "../../types.ts"

export function skillsHandlers(d: Daemon) {
  return {
    "hooks.status": (_c, p: { account?: string | null }) =>
      claudeAccounts(d, p?.account).map((a) => hookStatus(a, hookCommand())),
    "hooks.install": (_c, p: { account?: string | null }) =>
      claudeAccounts(d, p?.account).map((a) => installHooks(a, hookCommand())),
    "hooks.uninstall": (_c, p: { account?: string | null }) =>
      claudeAccounts(d, p?.account).map((a) => uninstallHooks(a, hookCommand())),
    // skills (skills.ts): machine-wide in ~/.agents/skills, or a project's in .agents/skills.
    "skills.list": async (_c, p: { cwd?: string }) => {
      const project = await skillScope(d, { cwd: p?.cwd }).catch(() => null)
      return {
        global: listSkills(await skillScope(d, { global: true })),
        project: project?.scope === "project" ? { root: project.root, skills: listSkills(project) } : null,
        // what a project's links are made as here (on Windows, junctions until symlinks can be made).
        links: linkKind(),
      }
    },
    // a project's skill links: what they can be here, put right; with enable, on Windows without
    // symlinks, Settings opens where Developer Mode is turned on (the user does that, Windows asks).
    "skills.links": async (_c, p: { cwd?: string; enable?: boolean }) => {
      const opened = Boolean(p?.enable) && linkKind() === "junction" && openDeveloperSettings()
      const project = await skillScope(d, { cwd: p?.cwd }).catch(() => null)
      const repair = project ? repairProjectLinks(project) : null
      return {
        platform: process.platform,
        kind: linkKind(),
        developerMode: developerMode(),
        opened,
        project: project && repair ? { root: project.root, ...repair } : null,
      }
    },
    "skills.inspect": (_c, p: { spec: string; cwd?: string; ref?: string | null }) =>
      inspectSource(String(p?.spec ?? ""), p?.cwd ?? process.cwd(), { audits: true, ref: p?.ref ?? null }),
    "skills.add": async (
      _c,
      p: {
        spec: string
        cwd?: string
        global?: boolean
        names?: string[]
        all?: boolean
        force?: boolean
        ref?: string | null
      },
    ) => {
      const ref = await skillScope(d, { global: Boolean(p?.global), cwd: p?.cwd })
      return addSkills(ref, {
        spec: String(p?.spec ?? ""),
        cwd: p?.cwd ?? process.cwd(),
        names: p?.names ?? [],
        all: Boolean(p?.all),
        force: Boolean(p?.force),
        ref: p?.ref ?? null,
      })
    },
    "skills.remove": async (_c, p: { names: string[]; cwd?: string; global?: boolean }) => {
      const ref = await skillScope(d, { global: Boolean(p?.global), cwd: p?.cwd })
      const removed: string[] = []
      const notFound: string[] = []
      for (const n of (p?.names ?? []) as string[]) ((await removeSkill(ref, n)).removed ? removed : notFound).push(n)
      return { scope: ref.scope, removed, notFound }
    },
    "skills.check": async (_c, p: { cwd?: string; global?: boolean; project?: boolean; names?: string[] }) => {
      const out = []
      for (const ref of await skillScopes(d, p)) out.push(...(await checkSkills(ref, p?.names ?? [])))
      return out
    },
    "skills.update": async (
      _c,
      p: { cwd?: string; global?: boolean; project?: boolean; names?: string[]; force?: boolean },
    ) => {
      const updated = []
      const skipped = []
      for (const ref of await skillScopes(d, p)) {
        const r = await updateSkills(ref, p?.names ?? [], Boolean(p?.force))
        updated.push(...r.updated)
        skipped.push(...r.skipped)
      }
      return { updated, skipped }
    },
    "skills.restore": async (_c, p: { cwd?: string; force?: boolean }) => {
      const project = await skillScope(d, { cwd: p?.cwd })
      const r = await restoreSkills(project, Boolean(p?.force))
      // the machine's skills get their links too (an account added since, an agent set up since).
      const global = await restoreSkills(await skillScope(d, { global: true }), false)
      return { root: project.root, ...r, globalLinked: global.linked }
    },
    // agent plugins (plugins.ts), through each agent's own plugin command, for every account on it.
    "plugins.list": async (_c, p: { cwd?: string }) => {
      const installed = await detectAgents()
      const root = p?.cwd ? await G.worktreeRoot(p.cwd).catch(() => null) : null
      const agents = []
      for (const agent of PLUGIN_AGENTS) {
        if (!installed[agent].installed) {
          agents.push({ agent, installed: false, homes: [] })
          continue
        }
        const homes = []
        for (const h of pluginHomes(d, agent))
          homes.push({ account: h.account, ...(await listPlugins(agent, h, root ?? paths.home)) })
        agents.push({ agent, installed: true, homes })
      }
      return { agents, project: root ? { root, plugins: loadRepoConfig(root).plugins } : null }
    },
    "plugins.inspect": (_c, p: { spec: string; cwd?: string }) =>
      inspectPluginSource(String(p?.spec ?? ""), p?.cwd ?? process.cwd()),
    "plugins.add": async (
      _c,
      p: { spec: string; cwd?: string; plugin?: string | null; agents?: string[] | null; project?: boolean },
    ) => {
      const root = p?.cwd ? await G.worktreeRoot(p.cwd).catch(() => null) : null
      if (p?.project && !root)
        throw new ArcoError(
          "not_in_project",
          `${p?.cwd ?? "Here"} isn't in a git repository.`,
          "arco plugins add <source>",
        )
      const info = await inspectPluginSource(String(p?.spec ?? ""), p?.cwd ?? process.cwd())
      const plugin = pickPlugin(info, p?.plugin ?? null, String(p?.spec))
      const results = await installPlugins(d, info, plugin, p?.agents ?? null, Boolean(p?.project), root ?? paths.home)
      const recorded = p?.project
        ? addProjectPlugin(
            root!,
            { source: info.source, plugin, ...(p?.agents?.length ? { agents: p.agents } : {}) },
            loadRepoConfig(root!).plugins,
          )
        : false
      return { source: info.source, plugin, results, recorded }
    },
    "plugins.remove": async (_c, p: { name: string; cwd?: string; agents?: string[] | null; project?: boolean }) => {
      const root = p?.cwd ? await G.worktreeRoot(p.cwd).catch(() => null) : null
      const name = String(p?.name ?? "")
      const installed = await detectAgents()
      const results: PluginResult[] = []
      for (const agent of pluginAgents(p?.agents ?? null)) {
        if (!installed[agent].installed) continue
        for (const h of pluginHomes(d, agent)) results.push(await removePlugin(agent, h, name, root ?? paths.home))
      }
      const unrecorded = p?.project && root ? removeProjectPlugin(root, name) : false
      return { name, results, unrecorded }
    },
    "plugins.sync": async (_c, p: { cwd?: string }) => {
      const root = p?.cwd ? await G.worktreeRoot(p.cwd).catch(() => null) : null
      if (!root)
        throw new ArcoError("not_in_project", `${p?.cwd ?? "Here"} isn't in a git repository.`, "arco plugins ls")
      const results: (PluginResult & { plugin: string })[] = []
      for (const want of loadRepoConfig(root).plugins) {
        let info: Awaited<ReturnType<typeof inspectPluginSource>>
        try {
          info = await inspectPluginSource(want.source, root)
        } catch (e) {
          results.push({ agent: "claude", account: null, ok: false, detail: (e as Error).message, plugin: want.plugin })
          continue
        }
        for (const r of await installPlugins(
          d,
          info,
          want.plugin,
          (want.agents as PluginAgent[] | undefined) ?? null,
          false,
          root,
          true,
        ))
          results.push({ ...r, plugin: want.plugin })
      }
      return { root, results }
    },
    // catalogs and discovery (catalog.ts): search, what fits a project, what's new, the scout.
    "skills.search": async (_c, p: { query: string; online?: boolean; limit?: number }) => {
      await catalogsRead(d)
      return searchSkills(String(p?.query ?? ""), { limit: p?.limit ?? 25, online: p?.online !== false })
    },
    "skills.suggest": async (_c, p: { cwd?: string; online?: boolean; limit?: number }) => {
      const project = await skillScope(d, { cwd: p?.cwd })
      await catalogsRead(d)
      const signals = detectStack(project.root!)
      const installed = new Set(
        [...listSkills(project), ...listSkills(await skillScope(d, { global: true }))].map((s) => s.name),
      )
      const r = await suggestSkills(signals, installed, { limit: p?.limit ?? 12, online: p?.online !== false })
      return { root: project.root, signals, ...r }
    },
    "skills.catalogs": () => {
      const index = readIndex()
      return {
        refreshedAt: index.refreshedAt,
        catalogs: catalogList().map((c) => ({
          ...c,
          ...(index.catalogs[c.source] ?? { commit: null, indexedAt: null, count: 0, error: null }),
        })),
      }
    },
    "skills.catalogs.add": async (_c, p: { source: string }) => {
      const source = String(p?.source ?? "").trim()
      parseSkillSource(source, paths.home)
      const cfg = loadUserConfig().skills
      const hidden = cfg.hide.filter((h) => h.toLowerCase() !== source.toLowerCase())
      const official = catalogList().some((c) => c.official && c.source.toLowerCase() === source.toLowerCase())
      const catalogs =
        official || cfg.catalogs.some((c) => c.toLowerCase() === source.toLowerCase())
          ? cfg.catalogs
          : [...cfg.catalogs, source]
      saveSkills({ ...cfg, catalogs, hide: hidden })
      const index = await refreshCatalogs({ only: [source] })
      return { source, ...index.catalogs[source] }
    },
    "skills.catalogs.remove": (_c, p: { source: string }) => {
      const source = String(p?.source ?? "").trim()
      const cfg = loadUserConfig().skills
      const own = cfg.catalogs.filter((c) => c.toLowerCase() !== source.toLowerCase())
      const official = catalogList().some((c) => c.official && c.source.toLowerCase() === source.toLowerCase())
      if (own.length === cfg.catalogs.length && !official)
        throw new ArcoError("not_found", `${source} isn't one of the catalogs.`, "arco skills catalogs")
      // a built-in catalog is hidden; one of the user's own is dropped.
      saveSkills({ ...cfg, catalogs: own, hide: official ? [...cfg.hide, source] : cfg.hide })
      const index = readIndex()
      delete index.catalogs[source]
      index.skills = index.skills.filter((s) => s.source !== source)
      writeIndex(index)
      return { source, removed: true }
    },
    "skills.refresh": async (_c, p: { force?: boolean }) => {
      const index = await refreshSkills(d, Boolean(p?.force))
      return { refreshedAt: index.refreshedAt, catalogs: Object.values(index.catalogs), skills: index.skills.length }
    },
    "skills.news": async (_c, p: { cwd?: string; markSeen?: boolean }) => {
      const news = catalogNews(p?.markSeen !== false)
      const updates = []
      for (const ref of await skillScopes(d, { cwd: p?.cwd })) updates.push(...(await checkSkills(ref).catch(() => [])))
      return { since: news.since, skills: news.skills, updates: updates.filter((u) => u.status === "update") }
    },
    "skills.scout": (_c, p: { cwd?: string; agent?: AgentKind; model?: string }) =>
      scoutSkills(d, String(p?.cwd ?? process.cwd()), { agent: p?.agent, model: p?.model }),
    // Codex: whether each account trusts arco's hooks (read from its config), and their review.
    "codexhooks.status": (_c, p: { account?: string | null }) =>
      codexAccounts(d, p?.account).map((a) => ({
        account: a.id,
        ...codexHooksTrust(codexHome(a.profileDir), hookCommand()),
      })),
    "codexhooks.review": (_c, p: { account?: string | null }) => reviewCodexHooks(d, p?.account ?? null),
    // arco's entries in the config files of agents that only read hooks and MCP servers from there.
    "agentconfig.status": (_c, p: { agent: string }) =>
      globalSetup(p?.agent)
        .status(selfCommand(), hookCommand())
        .map((f) => ({ ...f, changed: false })),
    "agentconfig.install": (_c, p: { agent: string }) => {
      const r = globalSetup(p?.agent).ensure(selfCommand(), hookCommand())
      // installed on purpose: it stays when no session runs.
      if (p?.agent === "grok") writeFileSync(grokKeepFile(), "")
      return [r.hooks, r.mcp].map((f) => ({
        file: f.file,
        state: f.ok ? "installed" : "invalid",
        changed: f.changed,
        error: f.error,
      }))
    },
    "agentconfig.uninstall": (_c, p: { agent: string }) => {
      const r = globalSetup(p?.agent).remove()
      if (p?.agent === "grok") rmSync(grokKeepFile(), { force: true })
      return [r.hooks, r.mcp].map((f) => ({
        file: f.file,
        state: f.ok ? "missing" : "invalid",
        changed: f.changed,
        error: f.error,
      }))
    },
    // arco in the config of agents it didn't start (arco mcp --outside): one entry per file, per agent and account.
    "outside.status": async (_c, p: { agent?: string | null }) => {
      const agent = outsideAgent(p?.agent)
      const rows = outsideStatus({ agent, accounts: d.store.listAccounts(), selfArgv: selfCommand() })
      if (agent) return rows
      // all of them: the agents installed here, and any other that has arco's entry.
      const found = await detectAgents()
      return rows.filter((r) => found[r.agent]?.installed || r.state !== "missing")
    },
    "outside.install": async (_c, p: { agent?: string | null }) => {
      const agents = await outsideAgents(p?.agent)
      return agents.flatMap((agent) =>
        installOutside({ agent, accounts: d.store.listAccounts(), selfArgv: selfCommand() }),
      )
    },
    "outside.uninstall": (_c, p: { agent?: string | null }) =>
      uninstallOutside({ agent: outsideAgent(p?.agent), accounts: d.store.listAccounts(), selfArgv: selfCommand() }),
  } satisfies Record<string, Handler>
}

/** the agent named, checked; none: all of them (null). */
function outsideAgent(agent: string | null | undefined): OutsideAgent | null {
  if (!agent) return null
  if (!isOutsideAgent(agent))
    throw new ArcoError(
      "invalid_arguments",
      `arco can add itself to ${OUTSIDE_AGENTS.join(", ")}; not ${agent}.`,
      "arco mcp install --agent claude",
    )
  return agent
}

/** the agents to add arco to: the one named, else every one of them installed on this machine. */
async function outsideAgents(agent: string | null | undefined): Promise<OutsideAgent[]> {
  const named = outsideAgent(agent)
  if (named) return [named]
  const found = await detectAgents()
  const list = OUTSIDE_AGENTS.filter((a) => found[a]?.installed)
  if (!list.length)
    throw new ArcoError(
      "not_found",
      `None of ${OUTSIDE_AGENTS.join(", ")} is installed here; name one to add arco to its config anyway.`,
      "arco mcp install --agent claude",
    )
  return list
}
