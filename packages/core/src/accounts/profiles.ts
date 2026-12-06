/**
 * task types and profiles: which agent, account, model and effort a kind of work gets.
 *
 * the user picks a task type for every new agent (never guessed). each type, and review, has a
 * profile in ~/.arco/config.toml:
 *
 *   [tasks]
 *   default = "general"
 *   [profiles.ui]
 *   agent = "claude"
 *   account = "work"
 *   model = "opus"
 *   effort = "high"
 *
 * missing values mean the agent's own default (for the account: the provider's default account).
 * explicit choices (a flag, the new-agent form) win over the profile, and a profile's account, model
 * and effort only apply to the agent they were set for.
 */
import path from "node:path"
import os from "node:os"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { stringify } from "smol-toml"
import { paths, ensureDir } from "../platform/paths.ts"
import { loadUserConfig } from "../platform/config.ts"
import { resolveArgv } from "../agents/adapters.ts"
import { AGENT_KINDS, type AgentKind, type TaskType, type UsageInfo } from "../types.ts"
import { parseAntigravityUsage } from "../agents/antigravity.ts"
import { ArcoError } from "../protocol.ts"
import { modelManifest } from "./manifest.ts"
import { capture } from "../platform/capture.ts"

export type { TaskType }
export type ProfileId = TaskType | "review" | "agent"

export const TASK_TYPES: { id: TaskType; label: string; hint: string }[] = [
  { id: "general", label: "General", hint: "anything that fits no other type" },
  { id: "ui", label: "UI", hint: "frontend: screens, components, styling" },
  { id: "backend", label: "Backend", hint: "APIs, data, services, infrastructure" },
  { id: "fullstack", label: "Frontend + backend", hint: "a change on both sides" },
  { id: "tough", label: "Tough", hint: "hard problems, deep debugging, design" },
  { id: "bugfix", label: "Minor bug fix", hint: "small, contained fixes" },
  { id: "research", label: "Research", hint: "read-only investigation that reports back" },
]
export const PROFILE_IDS: ProfileId[] = [...TASK_TYPES.map((t) => t.id), "review", "agent"]
export const PROFILE_LABELS: Record<ProfileId, string> = {
  ...(Object.fromEntries(TASK_TYPES.map((t) => [t.id, t.label])) as Record<TaskType, string>),
  review: "Review",
  agent: "arco agent",
}

export interface Profile {
  /** null: the default agent (review: "auto", a different provider than the author). */
  agent: AgentKind | "auto" | null
  /** an account label of the agent's provider, or "auto" (the least busy); null: the provider's default. */
  account: string | null
  /** null: the agent's own default model. */
  model: string | null
  /** null: the agent's own default effort. */
  effort: string | null
}

export interface Settings {
  defaultType: TaskType
  profiles: Record<ProfileId, Profile>
}

export function isTaskType(v: unknown): v is TaskType {
  return TASK_TYPES.some((t) => t.id === v)
}
export function isProfileId(v: unknown): v is ProfileId {
  return PROFILE_IDS.includes(v as ProfileId)
}

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null)

export function loadSettings(): Settings {
  const cfg = loadUserConfig() as any
  const profiles = {} as Record<ProfileId, Profile>
  for (const id of PROFILE_IDS) {
    const raw = cfg.profiles?.[id] ?? {}
    const agent = str(raw.agent)
    profiles[id] = {
      agent:
        agent === "auto"
          ? id === "review"
            ? "auto"
            : null
          : AGENT_KINDS.includes(agent as AgentKind)
            ? (agent as AgentKind)
            : null,
      account: str(raw.account),
      model: str(raw.model),
      effort: str(raw.effort),
    }
  }
  const def = cfg.tasks?.default
  return { defaultType: isTaskType(def) ? def : "general", profiles }
}

/** what a new agent of this type runs with, after explicit choices. */
export function resolveTask(
  type: TaskType | null,
  explicit: { agent?: AgentKind | null; account?: string | null; model?: string | null; effort?: string | null },
) {
  const settings = loadSettings()
  const prof = type ? settings.profiles[type] : null
  const fallback = loadUserConfig().agents.default
  const profAgent = prof?.agent && prof.agent !== "auto" ? prof.agent : fallback
  const agent: AgentKind = explicit.agent ?? profAgent
  // a profile's account, model and effort were chosen for its agent; another agent keeps its own defaults.
  const fits = prof !== null && profAgent === agent
  return {
    agent,
    /** undefined: nothing chosen (the provider's default account). */
    account: explicit.account !== undefined ? explicit.account : fits && prof!.account ? prof!.account : undefined,
    model: explicit.model ?? (fits ? prof!.model : null),
    effort: explicit.effort ?? (fits ? prof!.effort : null),
  }
}

// ---------------------------------------------------------------- writing config.toml

/**
 * write the profiles and default type into ~/.arco/config.toml. only the [tasks] and [profiles.*]
 * tables are rewritten; everything else in the file, comments included, stays as it was.
 */
const MARKER = "# Task types and profiles: written by arco's settings (arco settings, or the Settings tab)."

export function saveSettings(next: Settings, file = paths.config) {
  const text = existsSync(file) ? readFileSync(file, "utf8") : ""
  const kept: string[] = []
  let skipping = false
  for (const line of text.split(/\r?\n/)) {
    const header = /^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*(#.*)?$/.exec(line)
    if (header) {
      const name = header[1]!.replace(/["']/g, "")
      skipping = name === "tasks" || name === "profiles" || name.startsWith("profiles.")
    }
    if (!skipping && line !== MARKER) kept.push(line)
  }
  while (kept.length && !kept[kept.length - 1]!.trim()) kept.pop()

  const tables: Record<string, Record<string, string>> = {}
  for (const id of PROFILE_IDS) {
    const p = next.profiles[id]
    const t: Record<string, string> = {}
    if (p?.agent) t.agent = p.agent
    if (p?.account) t.account = p.account
    if (p?.model) t.model = p.model
    if (p?.effort) t.effort = p.effort
    if (Object.keys(t).length) tables[id] = t
  }
  const generated = stringify({ tasks: { default: next.defaultType }, profiles: tables }).trim()
  const out = [...kept, ...(kept.length ? [""] : []), MARKER, generated, ""]
  ensureDir(path.dirname(file))
  writeFileSync(file, out.join("\n"))
}

export function setProfile(id: ProfileId, patch: Partial<Profile>) {
  const s = loadSettings()
  s.profiles[id] = { ...s.profiles[id], ...patch }
  saveSettings(s)
  return s
}

export function setDefaultType(type: TaskType) {
  const s = loadSettings()
  s.defaultType = type
  saveSettings(s)
  return s
}

// ---------------------------------------------------------------- models and effort per agent

export interface ModelChoice {
  id: string
  label: string
  /** effort levels this model accepts; null when not known. */
  efforts: string[] | null
}

export interface AgentModels {
  agent: AgentKind
  models: ModelChoice[]
  /** effort levels the agent accepts when the model doesn't say; [] when arco can't set effort for it. */
  efforts: string[]
  /** where the list came from, shown next to it. */
  source: string
}

/** what the model manifest says for an agent (its models and effort levels), where the agent doesn't say. */
const manifestFor = (agent: string) => modelManifest().agents[agent] ?? {}

/** run a command and return its stdout, or null if it isn't installed, fails or takes too long. */
async function output(argv: string[], timeoutMs: number): Promise<string | null> {
  try {
    const r = await capture(resolveArgv(argv), { timeoutMs })
    return r.code === 0 ? r.out : null
  } catch {
    return null
  }
}

/** Claude Code's model aliases and the effort levels its --help lists. */
async function claudeModels(): Promise<AgentModels> {
  const help = await output(["claude", "--help"], 10_000)
  const m = help ? /--effort <level>[\s\S]*?\(([a-z,\s]+)\)/.exec(help) : null
  const known = manifestFor("claude")
  const efforts = m
    ? m[1]!
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : (known.efforts ?? [])
  const source =
    help === null
      ? "claude didn't answer; aliases and efforts from arco's model list"
      : m
        ? "Claude Code's aliases (arco's model list); efforts from claude --help"
        : "Claude Code's aliases (arco's model list)"
  const models = (known.models ?? []).map((x) => ({ id: x.id, label: x.label ?? x.id, efforts }))
  return { agent: "claude", models, efforts, source }
}

/** Codex's own model list (the one its /model picker shows), with each model's effort levels. */
async function codexModels(): Promise<AgentModels> {
  const home = process.env.CODEX_HOME ?? path.join(os.homedir(), ".codex")
  const file = path.join(home, "models_cache.json")
  try {
    const j = JSON.parse(readFileSync(file, "utf8"))
    const models: ModelChoice[] = (j.models ?? [])
      .filter((m: any) => m?.slug && m.visibility !== "hide")
      .sort((a: any, b: any) => (a.priority ?? 99) - (b.priority ?? 99))
      .map((m: any) => ({
        id: String(m.slug),
        label: String(m.display_name ?? m.slug),
        efforts: Array.isArray(m.supported_reasoning_levels)
          ? m.supported_reasoning_levels.map((l: any) => String(l.effort))
          : null,
      }))
    const efforts = [...new Set(models.flatMap((m) => m.efforts ?? []))]
    return { agent: "codex", models, efforts, source: "Codex's model list" }
  } catch {
    return {
      agent: "codex",
      models: [],
      efforts: manifestFor("codex").efforts ?? [],
      source: "Codex's model list wasn't found; type a model name",
    }
  }
}

/** `opencode models`: provider/model ids. effort is part of an OpenCode model (provider/model#variant). */
async function opencodeModels(): Promise<AgentModels> {
  const out = await output(["opencode", "models"], 20_000)
  if (out === null)
    return {
      agent: "opencode",
      models: [],
      efforts: [],
      source: "opencode didn't list its models; type one as provider/model",
    }
  const ids = out
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /^[\w.-]+\/[\w.:@-]+/.test(l))
  return {
    agent: "opencode",
    models: ids.map((id) => ({ id, label: id, efforts: null })),
    efforts: [],
    source: "opencode models; effort goes in the model as provider/model#variant",
  }
}

/** effort levels agy's --effort takes (its reference page, kept in arco's model list). */
const ANTIGRAVITY_EFFORTS = manifestFor("antigravity").efforts ?? ["low", "medium", "high", "xhigh", "max"]

/**
 * `agy models`: one model per line, its slug (as --model takes it) and then its name, tab apart. A
 * slug ending in an effort level (gemini-4-hydrogen-low) sets its own effort: no levels to pick.
 */
async function antigravityModels(): Promise<AgentModels> {
  const out = await output(["agy", "models"], 20_000)
  if (out === null)
    return {
      agent: "antigravity",
      models: [],
      efforts: ANTIGRAVITY_EFFORTS,
      source: "agy didn't list its models; type a model name",
    }
  const models = new Map<string, string>()
  for (const line of out.split(/\r?\n/)) {
    const [id = "", label] = line.trim().split(/\t+/)
    const slug = id.split(/\s+/)[0] ?? ""
    if (/^[a-z][\w.-]*\d[\w.-]*$/i.test(slug) && !models.has(slug)) models.set(slug, label?.trim() || slug)
  }
  const ownEffort = (id: string) => new RegExp(`-(${ANTIGRAVITY_EFFORTS.join("|")})$`, "i").test(id)
  return {
    agent: "antigravity",
    models: [...models].map(([id, label]) => ({ id, label, efforts: ownEffort(id) ? [] : null })),
    efforts: ANTIGRAVITY_EFFORTS,
    source: "agy models",
  }
}

/**
 * the plan's limits as `agy usage` reports them (it starts agy's backend: a few seconds). agy
 * reports the account signed in under ~/.gemini; with arco reading records from another folder
 * (ARCO_GEMINI_HOME) that account may not be theirs, so it isn't asked.
 */
export async function antigravityPlanLimits(): Promise<UsageInfo["limits"]> {
  if (process.env.ARCO_GEMINI_HOME) return null
  const out = await output(["agy", "usage"], 30_000)
  return out === null ? null : parseAntigravityUsage(out)
}

/**
 * `grok models`: a login line, the default, then one model per line ("  * grok-4.7 (default)",
 * "  - grok-4.5"); older versions gave bare ids. its effort levels aren't documented.
 */
export function parseGrokModels(out: string): string[] {
  const ids = out
    .split(/\r?\n/)
    .map((l) => /^\s*(?:[*-]\s+)?([a-z][\w.-]*\d[\w.-]*)(?:\s|$)/i.exec(l)?.[1] ?? "")
    .filter(Boolean)
  return [...new Set(ids)]
}

async function grokModels(): Promise<AgentModels> {
  const out = await output(["grok", "models"], 20_000)
  if (out === null)
    return { agent: "grok", models: [], efforts: [], source: "grok didn't list its models; type a model name" }
  return {
    agent: "grok",
    models: parseGrokModels(out).map((id) => ({ id, label: id, efforts: null })),
    efforts: [],
    source: "grok models",
  }
}

const modelCache = new Map<AgentKind, { at: number; value: Promise<AgentModels> }>()

export function listModels(agent: AgentKind, maxAgeMs = 10 * 60_000): Promise<AgentModels> {
  const hit = modelCache.get(agent)
  if (hit && Date.now() - hit.at < maxAgeMs) return hit.value
  const value: Promise<AgentModels> =
    agent === "claude"
      ? claudeModels()
      : agent === "codex"
        ? codexModels()
        : agent === "opencode"
          ? opencodeModels()
          : agent === "antigravity"
            ? antigravityModels()
            : agent === "grok"
              ? grokModels()
              : Promise.resolve({ agent, models: [], efforts: [], source: "a shell has no model" })
  modelCache.set(agent, { at: Date.now(), value })
  return value
}

/** agents arco can set effort for (OpenCode takes it in the model, as provider/model#variant). */
export const EFFORT_AGENTS: AgentKind[] = ["claude", "codex", "antigravity", "grok"]

/**
 * change a profile, checking it against what the agent accepts. switching the agent clears a model
 * and effort chosen for the previous one unless new ones are given. "default" (or null) clears.
 */
export async function updateProfile(
  id: ProfileId,
  patch: { agent?: string | null; account?: string | null; model?: string | null; effort?: string | null },
): Promise<Settings> {
  if (!isProfileId(id))
    throw new ArcoError("invalid_arguments", `Unknown profile ${id}; one of ${PROFILE_IDS.join(", ")}.`)
  const clear = (v: string | null | undefined) =>
    v === undefined ? undefined : v === null || v === "" || v === "default" ? null : v.trim()
  const settings = loadSettings()
  const cur = settings.profiles[id]
  const next: Profile = { ...cur }
  const agent = clear(patch.agent)
  if (agent !== undefined) {
    const ok = agent === null || AGENT_KINDS.includes(agent as AgentKind) || (agent === "auto" && id === "review")
    if (!ok)
      throw new ArcoError(
        "invalid_arguments",
        `Unknown agent ${agent}; one of ${[...AGENT_KINDS, ...(id === "review" ? ["auto"] : []), "default"].join(", ")}.`,
      )
    if (agent !== cur.agent) Object.assign(next, { agent, account: null, model: null, effort: null })
  }
  const account = clear(patch.account)
  if (account !== undefined) {
    // account ids (claude:work) name the provider too; the profile keeps the label.
    const label = account?.includes(":") ? account.split(":").slice(1).join(":") : account
    if (label !== null && label !== "auto" && !/^[A-Za-z0-9_-]{1,32}$/.test(label)) {
      throw new ArcoError(
        "invalid_arguments",
        `${account} isn't an account label; labels use letters, digits, - and _.`,
        "arco account ls",
      )
    }
    next.account = label
  }
  const model = clear(patch.model)
  if (model !== undefined) next.model = model
  const effort = clear(patch.effort)
  if (effort !== undefined) next.effort = effort
  const effective: AgentKind | "auto" = next.agent ?? (id === "review" ? "auto" : loadUserConfig().agents.default)
  if (effective === "auto" && (next.model || next.effort || next.account)) {
    throw new ArcoError(
      "invalid_arguments",
      "With agent auto the reviewer's provider isn't known yet, so an account, model or effort can't be set; pick an agent first.",
    )
  }
  if (next.account && effective === "shell") throw new ArcoError("invalid_arguments", "A shell has no account.")
  if (account?.includes(":") && account.split(":")[0] !== effective) {
    throw new ArcoError(
      "invalid_arguments",
      `${account} is a ${account.split(":")[0]} account, but this profile runs ${effective}.`,
    )
  }
  if (next.effort && effective !== "auto") {
    if (!EFFORT_AGENTS.includes(effective)) {
      throw new ArcoError(
        "invalid_arguments",
        `arco can't set effort for ${effective}${effective === "opencode" ? "; put it in the model as provider/model#variant" : ""}.`,
      )
    }
    const known = await listModels(effective)
    const own = known.models.find((m) => m.id === next.model)?.efforts
    if (own && !own.length)
      throw new ArcoError(
        "invalid_arguments",
        `${next.model} sets its own effort (it's in the name); leave effort unset or pick another model.`,
      )
    const levels = own ?? known.efforts
    if (levels.length && !levels.includes(next.effort)) {
      throw new ArcoError(
        "invalid_arguments",
        `${effective}${next.model ? ` (${next.model})` : ""} takes effort ${levels.join(", ")}; not ${next.effort}.`,
      )
    }
  }
  settings.profiles[id] = next
  saveSettings(settings)
  return settings
}
