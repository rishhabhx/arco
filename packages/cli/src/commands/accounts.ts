/** commands for accounts, usage, the agents installed, and settings. */
import { ArcoClient } from "@arco/core/client"
import { ArcoError } from "@arco/core/protocol"
import { paths } from "@arco/core/platform/paths"
import {
  type AccountInfo,
  type AccountStatus,
  type SessionInfo,
  AGENT_KINDS,
  type AgentKind,
  type AccountProvider,
  type Gateway,
} from "@arco/core/types"
import { formatCost, formatLimits, formatTokens, type UsageRow, type UsageSummary } from "@arco/core/accounts/usage"
import {
  isProfileId,
  isTaskType,
  listModels,
  loadSettings,
  PROFILE_IDS,
  PROFILE_LABELS,
  setDefaultType,
  TASK_TYPES,
  updateProfile,
  type Settings,
} from "@arco/core/accounts/profiles"
import { agentVersions, updateCommand, AGENT_PACKAGES } from "@arco/core/agents/agentupdates"
import {
  loadContinueTargets,
  loadUserConfig,
  saveContinueTargets,
  saveNaming,
  saveNotify,
  savePower,
  saveSessionDefaults,
  sessionPref,
  SESSION_PREFS,
  type SessionPref,
  type UserConfig,
} from "@arco/core/platform/config"
import { resolveArgv } from "@arco/core/agents/adapters"
import { refreshModelManifest } from "@arco/core/accounts/manifest"
import { attach } from "../attach.ts"
import { flagText, out, PREF_FLAGS, PREF_LABELS, readSecret, signedInAs, table, boxTable } from "./shared.ts"
import type { Ctx, OfflineCtx, CommandModule } from "./shared.ts"

/** arco agents */
async function agentsCommand({ rest, json }: OfflineCtx): Promise<number> {
  const all = await agentVersions()
  if (rest[0] !== "update") {
    out(json, { agents: all }, () =>
      all.length
        ? `${boxTable(
            all.map((v) => [
              v.agent,
              v.installed ?? "?",
              v.latest ?? "unknown",
              v.outdated ? "update" : v.latest ? "up to date" : "",
              v.owner === "manual" ? (v.update ?? "manual") : v.owner,
            ]),
            ["AGENT", "INSTALLED", "LATEST", "", "UPDATES WITH"],
          )}${all.some((v) => v.outdated) ? "\nUpdate: arco agents update [agent]" : ""}`
        : "None of the agents arco tracks releases for (Claude Code, Codex, OpenCode) is installed.",
    )
    return 0
  }
  const named = rest[1] as AgentKind | undefined
  if (named && !AGENT_PACKAGES[named])
    throw new ArcoError("invalid_arguments", `arco tracks releases for ${Object.keys(AGENT_PACKAGES).join(", ")}.`)
  const targets = all.filter((v) => (named ? v.agent === named : v.outdated))
  if (named && !targets.length) throw new ArcoError("not_found", `${named} isn't installed here.`)
  const done: { agent: string; from: string | null; to: string | null; how: string }[] = []
  for (const v of targets) {
    if (!v.outdated && named) {
      done.push({
        agent: v.agent,
        from: v.installed,
        to: v.installed,
        how: v.latest ? "up to date" : "latest unknown",
      })
      continue
    }
    const cmd = updateCommand(v.owner, AGENT_PACKAGES[v.agent]!)
    if (!cmd) {
      if (named)
        throw new ArcoError(
          "not_owned",
          `${v.agent} wasn't installed with npm, bun or pnpm, so arco leaves updating it to you.`,
          v.update ?? undefined,
        )
      done.push({
        agent: v.agent,
        from: v.installed,
        to: null,
        how: `yourself: ${v.update ?? "the way you installed it"}`,
      })
      continue
    }
    process.stderr.write(`${cmd.join(" ")}\n`)
    const p = Bun.spawn(resolveArgv(cmd), { stdin: "ignore", stdout: 2, stderr: 2, windowsHide: true })
    const code = await p.exited
    if (code !== 0) throw new ArcoError("update_failed", `${cmd.join(" ")} exited ${code}.`)
    done.push({ agent: v.agent, from: v.installed, to: v.latest, how: v.owner })
  }
  out(json, { updated: done }, () =>
    done.length
      ? done.map((d) => `${d.agent}: ${d.to && d.to !== d.from ? `${d.from} → ${d.to} (${d.how})` : d.how}`).join("\n")
      : "Every agent is up to date.",
  )
  return 0
}

/** arco settings */
async function settingsCommand({ rest, flags, json }: OfflineCtx): Promise<number> {
  const sub = rest[0] ?? "show"
  const showSettings = (st: Settings) =>
    out(json, { settings: st }, () => {
      const rows = PROFILE_IDS.map((id) => {
        const p = st.profiles[id]
        const agent = p.agent ?? (id === "review" ? "auto" : "default")
        return [
          `${PROFILE_LABELS[id]}${id === st.defaultType ? " (default)" : ""}`,
          id,
          agent,
          p.account ?? "default",
          p.model ?? "default",
          p.effort ?? "default",
        ]
      })
      return `${boxTable(rows, ["TYPE", "ID", "AGENT", "ACCOUNT", "MODEL", "EFFORT"])}\n"default" is the agent's own (the account: the provider's default one); review "auto" picks a different provider than the author. Saved in ${paths.config}`
    })
  if (sub === "show") {
    showSettings(loadSettings())
    return 0
  }
  if (sub === "set") {
    const id = rest[1]
    if (!id || !isProfileId(id))
      throw new ArcoError("invalid_arguments", `Which profile? One of: ${PROFILE_IDS.join(", ")}.`, "arco settings")
    if (
      flags.agent === undefined &&
      flags.account === undefined &&
      flags.model === undefined &&
      flags.effort === undefined
    ) {
      throw new ArcoError(
        "missing_argument",
        "Nothing to set: pass --agent, --account, --model and/or --effort.",
        `arco settings set ${id} --agent codex --effort high`,
      )
    }
    const str = (v: unknown) => (v === undefined ? undefined : String(v))
    showSettings(
      await updateProfile(id, {
        agent: str(flags.agent),
        account: str(flags.account),
        model: str(flags.model),
        effort: str(flags.effort),
      }),
    )
    return 0
  }
  if (sub === "default") {
    const type = rest[1]
    if (!type || !isTaskType(type))
      throw new ArcoError("invalid_arguments", `Which task type? One of: ${TASK_TYPES.map((t) => t.id).join(", ")}.`)
    showSettings(setDefaultType(type))
    return 0
  }
  if (sub === "models" && flags.refresh) {
    const r = await refreshModelManifest()
    out(json, r, () =>
      r.changed
        ? `arco's model list is now from ${r.updatedAt} (${r.from}).`
        : `arco's model list from ${r.updatedAt} is the newest.`,
    )
    if (!rest[1]) return 0
  }
  if (sub === "models") {
    const agent = rest[1] as AgentKind
    if (!agent || !AGENT_KINDS.includes(agent))
      throw new ArcoError("invalid_arguments", `Which agent? One of: ${AGENT_KINDS.join(", ")}.`)
    const m = await listModels(agent)
    out(json, { models: m }, () =>
      m.models.length
        ? `${table(
            m.models.map((x) => [x.id, x.label === x.id ? "" : x.label, (x.efforts ?? m.efforts).join(" ")]),
            ["MODEL", "NAME", "EFFORT"],
          )}\nfrom ${m.source}`
        : `No models listed (${m.source}).`,
    )
    return 0
  }
  // the defaults in [sessions]: no daemon needed.
  if (sub === "sessions") {
    const patch: Partial<Record<SessionPref, boolean>> = {}
    for (const k of SESSION_PREFS) {
      const v = flags[PREF_FLAGS[k]]
      if (v === undefined) continue
      if (v !== "on" && v !== "off") throw new ArcoError("invalid_arguments", `--${PREF_FLAGS[k]} is on or off.`)
      patch[k] = v === "on"
    }
    const now = Object.keys(patch).length ? saveSessionDefaults(patch) : loadUserConfig().sessions
    out(
      json,
      { sessions: now },
      () => `${boxTable(
        SESSION_PREFS.map((k) => [PREF_LABELS[k], now[k] ? "on" : "off"]),
        ["EVERY SESSION", "DEFAULT"],
      )}
One session's own: arco settings session <id>. Saved in ${paths.config}`,
    )
    return 0
  }
  // how arco tells you: config.toml's [notify]; --test asks the daemon to send one.
  if (sub === "notify") {
    const patch: Partial<UserConfig["notify"]> = {}
    for (const k of ["desktop", "bell", "finished"] as const) {
      const v = flags[k]
      if (v === undefined) continue
      if (v !== "on" && v !== "off") throw new ArcoError("invalid_arguments", `--${k} is on or off.`)
      patch[k] = v === "on"
    }
    for (const k of ["ntfy", "webhook"] as const) {
      const v = flags[k]
      if (v === undefined) continue
      if (v === "off") patch[k] = ""
      else if (typeof v === "string" && /^https?:\/\/\S+$/.test(v)) patch[k] = v
      else throw new ArcoError("invalid_arguments", `--${k} is a URL (https://…) or off.`)
    }
    const now = Object.keys(patch).length ? saveNotify(patch) : loadUserConfig().notify
    let test: { desktop: boolean; ntfy: string | null; webhook: string | null; push: number } | null = null
    if (flags.test) {
      const d = await ArcoClient.connect({ client: "cli" })
      try {
        test = await d.request("notify.test")
      } finally {
        d.close()
      }
    }
    const onOff = (b: boolean) => (b ? "on" : "off")
    const rows = [
      ["desktop notification", onOff(now.desktop)],
      ["the dashboard's bell", onOff(now.bell)],
      ["when a turn finishes too", onOff(now.finished)],
      ["phone (ntfy topic)", now.ntfy || "not set"],
      ["webhook", now.webhook || "not set"],
    ]
    const testLine = test
      ? `\nTest sent: desktop ${test.desktop ? "shown" : "off or unavailable"}${now.ntfy ? `, ntfy ${test.ntfy}` : ""}${now.webhook ? `, webhook ${test.webhook}` : ""}${test.push ? `, ${test.push} paired browser${test.push === 1 ? "" : "s"} by web push` : ""}.`
      : ""
    out(
      json,
      { notify: now, test },
      () =>
        `${boxTable(rows, ["TELLS YOU BY", "NOW"])}\nPer session: arco settings session <id> --notify on|off. Saved in ${paths.config}${testLine}`,
    )
    return 0
  }
  if (sub === "naming") {
    const v = flags.auto
    if (v !== undefined && v !== "on" && v !== "off") throw new ArcoError("invalid_arguments", "--auto is on or off.")
    const patch: Partial<UserConfig["naming"]> = {}
    if (v !== undefined) patch.auto = v === "on"
    if (typeof flags.model === "string") patch.model = flags.model
    const now = Object.keys(patch).length ? saveNaming(patch) : loadUserConfig().naming
    out(
      json,
      { naming: now },
      () =>
        `names new tasks with a model: ${now.auto ? `on (${now.agent} ${now.model})` : "off"}\nA repository's conventions: [naming] instructions = "…" in its arco.toml. Saved in ${paths.config}`,
    )
    return 0
  }
  // where a session at its usage limit goes on ([continue]), and whether every session does (auto-continue).
  if (sub === "continue") {
    const action = rest[1]
    let list = loadContinueTargets()
    const before = JSON.stringify(list)
    const index = (v: string | undefined) => {
      const n = Number(v)
      if (!Number.isInteger(n) || n < 1 || n > list.length)
        throw new ArcoError(
          "invalid_arguments",
          list.length ? `Which entry? 1 to ${list.length}.` : "The list is empty.",
          "arco settings continue",
        )
      return n - 1
    }
    if (action === "add") {
      const account = rest[2]
      if (!account || !/^(claude|codex|opencode|antigravity|grok|fx):\S+$/.test(account))
        throw new ArcoError(
          "invalid_arguments",
          "Add an account by its id: <agent>:<label>, as arco account ls lists them.",
          "arco settings continue add codex:default",
        )
      list = [
        ...list,
        { account, model: flagText(flags, "model", "m") ?? null, effort: flagText(flags, "effort") ?? null },
      ]
    } else if (action === "rm") list = list.filter((_, k) => k !== index(rest[2]))
    else if (action === "move") {
      const from = index(rest[2])
      const to = index(rest[3])
      const [item] = list.splice(from, 1)
      list.splice(to, 0, item!)
    } else if (action === "clear") list = []
    else if (action !== undefined)
      throw new ArcoError(
        "invalid_arguments",
        `Unknown action ${action}: add, rm, move or clear.`,
        "arco settings continue",
      )
    if (JSON.stringify(list) !== before) list = saveContinueTargets(list)
    const auto = flags.auto
    if (auto !== undefined && auto !== "on" && auto !== "off")
      throw new ArcoError("invalid_arguments", "--auto is on or off.")
    const on =
      auto === undefined
        ? loadUserConfig().sessions.autoContinue
        : saveSessionDefaults({ autoContinue: auto === "on" }).autoContinue
    out(
      json,
      { autoContinue: on, to: list },
      () =>
        `${
          list.length
            ? boxTable(
                list.map((t, k) => [String(k + 1), t.account, t.model ?? "default", t.effort ?? "default"]),
                ["#", "ACCOUNT", "MODEL", "EFFORT"],
              )
            : "No accounts to go on with yet: arco settings continue add <account> [--model m] [--effort e]"
        }
auto-continue: ${on ? "on" : "off"} for every session (--auto on|off; one session's own: arco settings session <id> --auto-continue on|off)
A session at its usage limit goes on with the first of these that isn't at its limit too: the same conversation on another
account of its provider (Claude Code, Codex), else handed to that agent with the whole conversation. Saved in ${paths.config}`,
    )
    return 0
  }
  if (sub === "power") {
    const v = flags["keep-awake"]
    if (v !== undefined && v !== "on" && v !== "off")
      throw new ArcoError("invalid_arguments", "--keep-awake is on or off.")
    const now = v === undefined ? loadUserConfig().power : savePower({ keepAwake: v === "on" })
    out(
      json,
      { power: now },
      () => `keep the computer awake while agents work: ${now.keepAwake ? "on" : "off"}\nSaved in ${paths.config}`,
    )
    return 0
  }
  if (sub !== "session") throw new ArcoError("invalid_arguments", `Unknown settings command ${sub}.`, "arco settings")
  const c = await ArcoClient.connect({ client: "cli" })
  try {
    const id = rest[1]
    if (!id) throw new ArcoError("missing_argument", "Which session? Pass its id.", "arco ls")
    const prefs: Partial<Record<SessionPref, boolean | null>> = {}
    for (const k of SESSION_PREFS) {
      const v = flags[PREF_FLAGS[k]]
      if (v === undefined) continue
      if (v !== "on" && v !== "off" && v !== "default")
        throw new ArcoError("invalid_arguments", `--${PREF_FLAGS[k]} is on, off or default.`)
      prefs[k] = v === "default" ? null : v === "on"
    }
    const s: SessionInfo = Object.keys(prefs).length
      ? await c.request("session.prefs", { id, prefs })
      : await c.request("session.get", { id })
    const cfg = loadUserConfig()
    const own = (s.meta.prefs ?? {}) as Partial<Record<SessionPref, boolean>>
    const rows = SESSION_PREFS.map((k) => [
      PREF_LABELS[k],
      sessionPref(s.meta, k, cfg) ? "on" : "off",
      typeof own[k] === "boolean" ? "this session" : "default",
    ])
    out(
      json,
      {
        session: s.id,
        prefs: Object.fromEntries(
          SESSION_PREFS.map((k) => [k, { on: sessionPref(s.meta, k, cfg), own: typeof own[k] === "boolean" }]),
        ),
      },
      () => `${s.id}  ${s.title}
${boxTable(rows, ["SETTING", "NOW", "FROM"])}`,
    )
    return 0
  } finally {
    c.close()
  }
}

/** arco usage */
async function usageCommand({ c, flags, json }: Ctx): Promise<number> {
  let repoPath: string | null = flags.repo ? String(flags.repo) : null
  if (flags.here) repoPath = (await c.request("repo.info", { cwd: process.cwd() })).repoPath
  const u: UsageSummary = await c.request("usage.summary", { repoPath })
  out(json, u, () => {
    const src = (r: UsageRow) =>
      [r.tokensSource, r.costSource].filter((x, i, a) => x !== "unknown" && a.indexOf(x) === i).join("/") || "unknown"
    const lines = [
      table(
        [
          ...u.providers.map((r) => [
            r.key,
            String(r.sessions),
            formatTokens(r),
            formatCost(r),
            src(r),
            r.models.join(", ") || "-",
          ]),
          ["total", String(u.total.sessions), formatTokens(u.total), formatCost(u.total), src(u.total), ""],
        ],
        ["PROVIDER", "SESSIONS", "TOKENS", "COST", "SOURCE", "MODELS"],
      ),
      "",
      table(
        u.accounts.map((r) => [
          r.key,
          String(r.sessions),
          formatTokens(r),
          formatLimits(r),
          r.limits ? `${r.limitsSource}${r.plan ? `, ${r.plan} plan` : ""}` : "not reported",
        ]),
        ["ACCOUNT", "SESSIONS", "TOKENS", "PLAN LIMITS", "LIMITS SOURCE"],
      ),
    ]
    if (flags.sessions) {
      lines.push(
        "",
        table(
          u.sessions.map((r) => [r.id, r.agent, formatTokens(r), formatCost(r), src(r), r.title]),
          ["SESSION", "AGENT", "TOKENS", "COST", "SOURCE", "TITLE"],
        ),
      )
    }
    const missing = u.total.sessions - u.total.withTokens
    lines.push(
      "",
      `Covers ${u.scope}.`,
      `reported: the agent's own numbers · counted: arco summed the agent's per-message records · estimated: a price-table guess.${missing ? `\n${missing} session${missing > 1 ? "s have" : " has"} no usage records yet, so "≥" totals are lower bounds.` : ""}`,
    )
    return lines.join("\n")
  })
  return 0
}

/** arco account, arco accounts */
async function accountCommand({ c, rest, flags, json }: Ctx): Promise<number> {
  const sub = rest[0] ?? "ls"
  if (sub === "ls" || sub === "list") {
    const accounts = await c.request("account.list", { status: true, refresh: Boolean(flags.refresh) })
    out(json, { accounts }, () =>
      table(
        accounts.map((a) => [
          a.id,
          a.isDefault ? "default" : "",
          signedInAs(a.status),
          a.profileDir ?? "(your normal login)",
          String(a.running),
        ]),
        ["ACCOUNT", "", "SIGNED IN", "PROFILE", "RUNNING"],
      ),
    )
    return 0
  }
  if (sub === "add") {
    const gateway = typeof flags.gateway === "string" ? flags.gateway : null
    // a gateway account is named after its gateway unless named otherwise.
    const [provider, label = gateway ?? undefined] = rest.slice(1)
    if (!provider || !label)
      throw new ArcoError(
        "missing_argument",
        "Usage: arco account add <claude|codex|opencode> <label> [--gateway vercel|openrouter]",
      )
    // the daemon checks the provider and gateway, and says which it takes.
    const a: AccountInfo = await c.request("account.add", {
      provider: provider as AccountProvider,
      label,
      inherit: typeof flags.inherit === "boolean" ? flags.inherit : undefined,
      gateway: gateway as Gateway | null,
    })
    out(json, { account: a }, () =>
      a.gateway
        ? `Added ${a.id} (${a.profileDir}). Give it its API key: arco account key ${a.id}`
        : `Added ${a.id} (${a.profileDir}). Sign it in: arco account login ${a.id}`,
    )
    return 0
  }
  if (sub === "key") {
    const id = rest[1]
    if (!id) throw new ArcoError("missing_argument", "Which account?", "arco account ls")
    if (flags.clear) {
      const r: { status: AccountStatus | null } = await c.request("account.logout", { id, cwd: process.cwd() })
      out(json, r, () => `${id}: key forgotten`)
      return 0
    }
    const key = await readSecret(`API key for ${id} (it won't show): `)
    if (!key) throw new ArcoError("missing_argument", "No key given; pipe it in or type it at the prompt.")
    const r: { id: string; store: string; status: AccountStatus } = await c.request("account.setKey", { id, key })
    const where = r.store === "keychain" ? "in the system's credential store" : "in its profile folder"
    out(
      json,
      r,
      () =>
        `${r.id}: key kept ${where}; ${signedInAs(r.status)}${r.status.signedIn === null ? ` (${r.status.source})` : ""}`,
    )
    return 0
  }
  if (sub === "login") {
    if (!rest[1]) throw new ArcoError("missing_argument", "Which account?", "arco account ls")
    const s: SessionInfo = await c.request("account.login", {
      id: rest[1],
      cwd: process.cwd(),
      force: Boolean(flags.force),
    })
    if (process.stdout.isTTY && !json) return attach(s.id)
    out(json, { session: s }, () => `Login running in session ${s.id}: arco attach ${s.id}`)
    return 0
  }
  if (sub === "logout") {
    if (!rest[1]) throw new ArcoError("missing_argument", "Which account?", "arco account ls")
    const r: { session: SessionInfo | null; status: AccountStatus | null } = await c.request("account.logout", {
      id: rest[1],
      cwd: process.cwd(),
    })
    if (r.session && process.stdout.isTTY && !json) return attach(r.session.id)
    out(json, r, () =>
      r.session
        ? `Sign-out running in session ${r.session.id}: arco attach ${r.session.id}`
        : `${rest[1]}: ${signedInAs(r.status ?? undefined)}`,
    )
    return 0
  }
  if (sub === "default" || sub === "rm" || sub === "remove") {
    if (!rest[1]) throw new ArcoError("missing_argument", "Which account?", "arco account ls")
    await c.request(sub === "default" ? "account.default" : "account.remove", {
      id: rest[1],
      deleteProfile: Boolean(flags["delete-profile"]),
    })
    out(json, { ok: true }, () => (sub === "default" ? `${rest[1]} is now the default` : `Removed ${rest[1]}`))
    return 0
  }
  throw new ArcoError("unknown_command", `Unknown command arco account ${sub}.`, "arco --help")
}

export const commands: CommandModule["commands"] = {
  usage: usageCommand,
  account: accountCommand,
  accounts: accountCommand,
}
export const offline: CommandModule["offline"] = { agents: agentsCommand, settings: settingsCommand }
