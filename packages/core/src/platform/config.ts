/**
 * configuration.
 *   ~/.arco/config.toml   personal preferences (terminal, default agents, display)
 *   <repo>/arco.toml      project settings a team can commit (worktree setup, review guidelines)
 */
import path from "node:path"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { parse, stringify } from "smol-toml"
import { paths } from "./paths.ts"
import type { AgentKind } from "../types.ts"
import type { StepDef } from "../coordination/pipeline.ts"
import type { ScheduleDef } from "../coordination/schedules.ts"

export interface RepoConfig {
  worktree: {
    /** untracked files to copy from the main checkout into each new worktree. */
    copy: string[]
    /** also copy every untracked env file (.env, .env.local, apps/web/.env…) found in the main checkout. */
    env: boolean
    /** the branch new worktrees start from; null: the main checkout's current branch. */
    base: string | null
    /** command run in a new worktree before the agent starts, e.g. "bun install". */
    setup: string | null
    /** ignored build state copied from the main checkout first (copy-on-write where available), e.g. ["node_modules"]. */
    warm: string[]
    /** where worktrees go: "beside" the repo (<repo>.arco/), "inside" it (<repo>/.arco/worktrees), or a directory. */
    location: string | null
  }
  review: {
    /** extra instructions given to every reviewer agent. */
    guidelines: string | null
    /** default reviewer: an agent kind, or "auto" to prefer a different provider than the author. */
    agent: AgentKind | "auto"
  }
  /** a folder of several repositories (not one itself): what a task in it works across. */
  workspace: {
    /** the repositories (their folders) a task gets a worktree of when none are named; empty: none, it runs in the folder. */
    repos: string[]
  }
  naming: {
    /** how this repository names things, told to the model that names sessions ("feat/<x> or fix/<x>"). */
    instructions: string | null
  }
  /** prompts and pipelines that start on a schedule ([[schedules]]; see schedules.ts). */
  schedules: ScheduleDef[]
  /** named commands for the project ([scripts] dev = "bun run dev"), run in a session's worktree. */
  scripts: Record<string, string>
  /** named pipelines: [[pipelines.<name>.steps]] tables, run with `arco run <name> "<task>"`. */
  pipelines: Record<string, { description?: string; steps?: StepDef[] }>
  /** agent plugins the team uses ([[plugins]] source, plugin, agents): `arco plugins sync` installs them. */
  plugins: { source: string; plugin: string; agents?: string[] }[]
}

export interface UserConfig {
  worktree: {
    /** personal default for worktree placement; a repo's arco.toml wins. */
    location: string
  }
  watch: {
    /** show agents arco did not start (other terminals, editor windows), found in their session records. */
    enabled: boolean
    /** false: only read records of arco's own sessions (usage, status), never list outside agents. */
    external: boolean
    /** how far back to look for activity. */
    windowHours: number
  }
  terminal: {
    /** argv template for opening an external terminal; "{cmd}" expands to the attach argv. */
    command: string[] | null
    /** Windows Terminal target: open as a tab in the current window or a new window. */
    windowsTarget: "tab" | "window"
  }
  agents: {
    default: AgentKind
  }
  acp: {
    /** command that speaks ACP for each agent kind, e.g. { claude = ["claude-code-acp"] }. */
    commands: Record<string, string[]>
  }
  queue: {
    /** most agents per account starting or working at once; more wait as "queued". 0: no limit. */
    perAccount: number
    /** per-account overrides, e.g. { "claude:work" = 1 }. */
    accounts: Record<string, number>
  }
  keys: {
    /** detach from an attached terminal (arco attach) or leave the embedded terminal (TUI). */
    detach: string
  }
  subagents: {
    /** give every agent arco starts the arco tools (arco mcp), so it can start sub-agents. */
    enabled: boolean
  }
  chat: {
    /**
     * what ⏎ does in arco's chat while the agent works: "queue" waits for its turn to end; "steer" ends the turn and
     * goes in at once. alt+⏎ does the other.
     */
    followUp: "queue" | "steer"
  }
  sessions: {
    /**
     * when the daemon starts again after it stopped (an update, a restart, a crash, a reboot), the
     * agents it ran resume their conversations, and one cut off mid-turn is asked to go on.
     * false: they wait as "detached" until resumed (arco resume <id>).
     */
    continueAfterRestart: boolean
    /**
     * when an agent hits its plan's usage limit and says when it resets, arco asks it to go on a
     * minute after the reset. false: only when asked (arco resume <id> --at-reset).
     */
    resumeAtLimitReset: boolean
    /** tell the user when it needs them, by the ways in [notify]. */
    notify: boolean
    /**
     * watch the pull request of its branch (through gh): a failed check, a conflict, or a review
     * or comment from someone else wakes the agent; a merge marks it done.
     */
    watchPr: boolean
    /**
     * when an agent hits its plan's usage limit, its work goes on by itself with the first of [continue]'s accounts
     * that can take it: the same conversation on another account of its provider, else handed to another agent with
     * the whole conversation. off by default: it can spend another account's or provider's plan.
     */
    autoContinue: boolean
  }
  /** where a session at its usage limit goes on, in order (auto-continue, [[continue.to]] tables). */
  continue: {
    to: ContinueTarget[]
  }
  notify: {
    /** a desktop notification when an agent needs you (approval, input, a failure, its usage limit). */
    desktop: boolean
    /** the dashboard rings the terminal's bell then. */
    bell: boolean
    /** also when an agent finishes its turn, not only when it needs you. */
    finished: boolean
    /**
     * an ntfy topic to send each notification to, for your phone: https://ntfy.sh/<topic> or your
     * own server. empty: none. it sends the session's title and what it needs to that address.
     */
    ntfy: string
    /** a URL each notification is POSTed to as JSON. empty: none. */
    webhook: string
  }
  power: {
    /** keep the computer from sleeping while any agent is at work (released a minute after). */
    keepAwake: boolean
  }
  naming: {
    /**
     * a new task given a prompt and no title gets its title and branch name from a cheap model
     * (a few tokens each), following the repository's [naming] instructions. off by default.
     */
    auto: boolean
    /** the agent asked (claude, through claude -p) and its model. */
    agent: string
    model: string
  }
  display: {
    /** "nerd": Nerd Font icons, for a terminal set in a font that has them; "plain": symbols every font has. */
    icons: "plain" | "nerd"
  }
  updates: {
    /**
     * look for a newer arco about every six hours, so the dashboard can say one is out. it asks the npm registry for
     * arco's latest version and tells it nothing else.
     */
    check: boolean
    /** install a newer arco as soon as one is out; the dashboard then offers to restart on it. off: it asks first. */
    auto: boolean
  }
  skills: {
    /** read the skill catalogs again about once a day, to say what's new and what has updates. */
    refresh: boolean
    /** catalogs of your own (owner/repo or git URLs), searched alongside the built-in ones. */
    catalogs: string[]
    /** built-in catalogs to leave out (owner/repo). */
    hide: string[]
    /** "weekly": a research agent looks for new skills and plugins for each saved project once a week (spends tokens). */
    scout: "off" | "weekly"
  }
  remote: {
    /**
     * listen for paired devices (phones, browsers, other machines) over HTTP and WebSocket. off until you pair a
     * device or turn it on: arco serve.
     */
    enabled: boolean
    /** the port it listens on. */
    port: number
    /**
     * the address it listens on: loopback by default, reached through tailscale serve, an SSH tunnel or a relay,
     * which carry it encrypted. devices sign in with their keys whichever way they come.
     */
    bind: string
    /**
     * the address devices reach it by, put first in pairing links: https://<machine>.<tailnet>.ts.net with
     * tailscale (arco serve on --tailscale), or a tunnel's or domain's of your own (--url). "" when only here.
     */
    publicUrl: string
    /** publicUrl is tailscale serve's, set up by arco (and taken down by arco serve off). */
    tailscale: boolean
    /**
     * a relay devices reach this host through from anywhere, without an open port: https://… "" when none. it
     * carries their connections end to end encrypted, and can't read them.
     */
    relay: string
  }
}

const REPO_DEFAULTS: RepoConfig = {
  worktree: { copy: [".env", ".env.local"], env: true, base: null, setup: null, warm: [], location: null },
  workspace: { repos: [] },
  review: { guidelines: null, agent: "auto" },
  scripts: {},
  schedules: [],
  naming: { instructions: null },
  pipelines: {},
  plugins: [],
}

const USER_DEFAULTS: UserConfig = {
  worktree: { location: "beside" },
  watch: { enabled: true, external: true, windowHours: 12 },
  terminal: { command: null, windowsTarget: "tab" },
  agents: { default: "claude" },
  queue: { perAccount: 0, accounts: {} },
  acp: { commands: {} },
  keys: { detach: "ctrl+]" },
  subagents: { enabled: true },
  chat: { followUp: "queue" },
  sessions: { continueAfterRestart: true, resumeAtLimitReset: true, notify: true, watchPr: true, autoContinue: false },
  continue: { to: [] },
  notify: { desktop: true, bell: true, finished: true, ntfy: "", webhook: "" },
  power: { keepAwake: true },
  naming: { auto: false, agent: "claude", model: "haiku" },
  display: { icons: "plain" },
  updates: { check: true, auto: false },
  skills: { refresh: true, catalogs: [], hide: [], scout: "off" },
  remote: { enabled: false, port: 7178, bind: "127.0.0.1", publicUrl: "", tailscale: false, relay: "" },
}

function readToml(file: string): Record<string, any> {
  if (!existsSync(file)) return {}
  try {
    return parse(readFileSync(file, "utf8")) as Record<string, any>
  } catch (e) {
    throw new Error(`Could not parse ${file}: ${(e as Error).message}`)
  }
}

function merge<T>(defaults: T, over: Record<string, any>): T {
  const out: any = Array.isArray(defaults) ? [...(defaults as any)] : { ...defaults }
  for (const [k, v] of Object.entries(over ?? {})) {
    const d = (defaults as any)?.[k]
    out[k] =
      d && typeof d === "object" && !Array.isArray(d) && v && typeof v === "object" && !Array.isArray(v)
        ? merge(d, v)
        : v
  }
  return out
}

export function loadRepoConfig(repoRoot: string | null): RepoConfig {
  if (!repoRoot) return REPO_DEFAULTS
  return merge(REPO_DEFAULTS, readToml(path.join(repoRoot, "arco.toml")))
}

export function loadUserConfig(): UserConfig {
  return merge(USER_DEFAULTS, readToml(paths.config))
}

/**
 * write the [display] table into ~/.arco/config.toml. only that table is rewritten; everything
 * else in the file, comments included, stays as it was.
 */
export function saveDisplay(display: UserConfig["display"], file = paths.config) {
  saveTable("display", display, file)
}

/** what a session does on its own; each follows its default in [sessions] unless set for the session. */
export type SessionPref = "continueAfterRestart" | "resumeAtLimitReset" | "notify" | "watchPr" | "autoContinue"
export const SESSION_PREFS: SessionPref[] = [
  "continueAfterRestart",
  "resumeAtLimitReset",
  "notify",
  "watchPr",
  "autoContinue",
]

/** one place a session at its usage limit can go on: an account, and the model and effort to use there. */
export interface ContinueTarget {
  /** an account id: claude:work, codex:default. */
  account: string
  /** null: on the same provider, the model the session ran; on another, that agent's default. */
  model: string | null
  /** null: as for the model. */
  effort: string | null
}

/** the [continue] list from config.toml: entries without an account id are left out. */
export function loadContinueTargets(cfg: UserConfig = loadUserConfig()): ContinueTarget[] {
  const raw: unknown[] = Array.isArray(cfg.continue?.to) ? cfg.continue.to : []
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null)
  return raw.flatMap((r) => {
    const o = (r ?? {}) as Record<string, unknown>
    const account = str(o.account)
    return account?.includes(":") ? [{ account, model: str(o.model), effort: str(o.effort) }] : []
  })
}

/** write the [continue] list into ~/.arco/config.toml, the rest of the file as it was. */
export function saveContinueTargets(to: ContinueTarget[], file = paths.config): ContinueTarget[] {
  const clean = to.map((t) => ({
    account: t.account,
    ...(t.model ? { model: t.model } : {}),
    ...(t.effort ? { effort: t.effort } : {}),
  }))
  saveTable("continue", { to: clean }, file)
  return loadContinueTargets()
}

/** a session's own choice (meta.prefs), else the default. */
export function sessionPref(
  meta: Record<string, unknown>,
  key: SessionPref,
  cfg: UserConfig = loadUserConfig(),
): boolean {
  const own = (meta.prefs as Partial<Record<SessionPref, boolean>> | null | undefined)?.[key]
  return typeof own === "boolean" ? own : cfg.sessions[key] !== false
}

/** change the session defaults in ~/.arco/config.toml's [sessions] table, the rest of the file as it was. */
export function saveSessionDefaults(
  patch: Partial<UserConfig["sessions"]>,
  file = paths.config,
): UserConfig["sessions"] {
  const next = { ...loadUserConfig().sessions, ...patch }
  saveTable("sessions", next, file)
  return next
}

/** change ~/.arco/config.toml's [notify] table, the rest of the file as it was. */
export function saveNotify(patch: Partial<UserConfig["notify"]>, file = paths.config): UserConfig["notify"] {
  const next = { ...loadUserConfig().notify, ...patch }
  saveTable("notify", next, file)
  return next
}

/** change ~/.arco/config.toml's [naming] table, the rest of the file as it was. */
export function saveNaming(patch: Partial<UserConfig["naming"]>, file = paths.config): UserConfig["naming"] {
  const next = { ...loadUserConfig().naming, ...patch }
  saveTable("naming", next, file)
  return next
}

/** change ~/.arco/config.toml's [power] table, the rest of the file as it was. */
export function savePower(patch: Partial<UserConfig["power"]>, file = paths.config): UserConfig["power"] {
  const next = { ...loadUserConfig().power, ...patch }
  saveTable("power", next, file)
  return next
}

/** change ~/.arco/config.toml's [remote] table, the rest of the file as it was. */
export function saveRemote(patch: Partial<UserConfig["remote"]>, file = paths.config): UserConfig["remote"] {
  const next = { ...loadUserConfig().remote, ...patch }
  saveTable("remote", next, file)
  return next
}

/** change ~/.arco/config.toml's [updates] table, the rest of the file as it was. */
export function saveUpdates(patch: Partial<UserConfig["updates"]>, file = paths.config): UserConfig["updates"] {
  const next = { ...loadUserConfig().updates, ...patch }
  saveTable("updates", next, file)
  return next
}

/** write the [skills] table into ~/.arco/config.toml, the rest of the file as it was. */
export function saveSkills(skills: UserConfig["skills"], file = paths.config) {
  saveTable("skills", skills, file)
}

function saveTable(name: string, value: object, file: string) {
  const text = existsSync(file) ? readFileSync(file, "utf8") : ""
  const kept: string[] = []
  let skipping = false
  for (const line of text.split(/\r?\n/)) {
    const header = /^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*(#.*)?$/.exec(line)
    // the table and its sub-tables ([continue] and [[continue.to]]) are rewritten together.
    if (header) {
      const h = header[1]!.replace(/["']/g, "")
      skipping = h === name || h.startsWith(`${name}.`)
    }
    if (!skipping) kept.push(line)
  }
  while (kept.length && !kept[kept.length - 1]!.trim()) kept.pop()
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, [...kept, ...(kept.length ? [""] : []), stringify({ [name]: value }).trim(), ""].join("\n"))
}
