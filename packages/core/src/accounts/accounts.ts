/**
 * Multiple accounts per provider.
 *
 * arco never handles provider tokens. An account is a profile directory, and the agent CLI is
 * pointed at it with the environment variable it already supports:
 *
 *   Claude Code  CLAUDE_CONFIG_DIR=<profile>   (credentials, settings, transcripts, history)
 *   Codex        CODEX_HOME=<profile>          (auth.json, config.toml, sessions/)
 *   OpenCode     XDG_DATA_HOME / XDG_STATE_HOME=<profile>/...  (auth.json, sessions)
 *   Antigravity  none: its sign-in lives in the system keyring and it has no profile setting, so it
 *                runs with the user's normal login only.
 *   Grok Build   none yet: only the user's normal login.
 *   fx           none yet: only the user's normal login (Vercel AI Gateway or a plan it signs in to).
 *
 * A gateway account (Claude Code, Codex or OpenCode through Vercel AI Gateway or OpenRouter) is a
 * profile like the others whose agent uses the gateway with an API key instead of signing in: the
 * one secret arco keeps (gateways.ts).
 *
 * Login runs the agent's own login flow inside an arco session, so the user signs in exactly as
 * they normally would. Each provider also has an implicit "default" account (profileDir = null)
 * that uses whatever the user is already logged in with.
 *
 * Who an account is signed in as comes from the agent's own status command, run with that
 * account's profile (never from a guess): `claude auth status`, `codex login status`.
 *
 * Switching a conversation to another account of the same provider copies the conversation's
 * record (Claude Code's transcript, Codex's rollout: one file each) into the other account's
 * profile, where the agent resumes it by id. Codex won't resume a thread under another model
 * provider than the one it was recorded with, so a rollout moving between a gateway account and
 * another one is copied as if recorded with the new account's provider. The copied bytes are remembered in carried.jsonl, so
 * activity counts each turn once, for the account that did it.
 */
import os from "node:os"
import path from "node:path"
import {
  appendFileSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { parse as parseToml } from "smol-toml"
import { ensureDir, paths } from "../platform/paths.ts"
import { antigravityHome } from "../agents/antigravity.ts"
import { grokHome } from "../agents/grok.ts"
import { resolveArgv } from "../agents/adapters.ts"
import { ArcoError } from "../protocol.ts"
import type { Store } from "../platform/store.ts"
import { copyOwnSkills, linkGlobalSkillsInto } from "../skills/skills.ts"
import { GATEWAY_NAMES, GATEWAY_PROVIDERS, GATEWAYS, gatewayStatus, isGateway, loadGatewayKey } from "./gateways.ts"
import type { AccountInfo, AccountProvider, AccountStatus, AgentKind, Gateway } from "../types.ts"
import { capture as runCaptured } from "../platform/capture.ts"

export const PROVIDERS: AccountProvider[] = ["claude", "codex", "opencode", "antigravity", "grok", "fx"]

/** Providers whose agent can be pointed at a profile folder, so they can have more than one account. */
export const PROFILE_PROVIDERS: AccountProvider[] = ["claude", "codex", "opencode"]

export function defaultAccountId(provider: AccountProvider) {
  return `${provider}:default`
}

export function ensureDefaultAccounts(store: Store) {
  const existing = new Set(store.listAccounts().map((a) => a.id))
  for (const provider of PROVIDERS) {
    const id = defaultAccountId(provider)
    if (!existing.has(id)) {
      store.insertAccount({
        id,
        provider,
        label: "default",
        profileDir: null,
        createdAt: Date.now(),
        isDefault: true,
        gateway: null,
      })
    }
  }
}

export function accountEnv(account: AccountInfo | null): Record<string, string> {
  if (!account?.profileDir) return {}
  const dir = account.profileDir
  switch (account.provider) {
    case "claude":
      return { CLAUDE_CONFIG_DIR: dir }
    case "codex":
      return { CODEX_HOME: dir }
    case "opencode":
      return { XDG_DATA_HOME: path.join(dir, "data"), XDG_STATE_HOME: path.join(dir, "state") }
    case "antigravity":
    case "grok":
    case "fx":
      return {}
  }
}

/** The command that signs a profile in, run inside an arco session so the user can complete it. */
export function loginArgv(provider: AccountProvider): string[] {
  switch (provider) {
    case "claude":
      return ["claude", "auth", "login"]
    case "codex":
      return ["codex", "login"]
    case "opencode":
      return ["opencode", "auth", "login"]
    case "antigravity":
      // No login command: starting it signs in.
      return ["agy"]
    case "grok":
      return ["grok", "login"]
    case "fx":
      return ["fx", "login"]
  }
}

/**
 * The command that signs an account out, and whether it asks anything (then it runs in a session,
 * like a sign-in). null: arco can't sign this provider out.
 */
export function logoutArgv(provider: AccountProvider): { argv: string[]; interactive: boolean } | null {
  switch (provider) {
    case "claude":
      return { argv: ["claude", "auth", "logout"], interactive: false }
    case "codex":
      return { argv: ["codex", "logout"], interactive: false }
    case "opencode":
      // Without arguments it asks which saved sign-in to remove.
      return { argv: ["opencode", "auth", "logout"], interactive: true }
    case "grok":
      return { argv: ["grok", "logout"], interactive: false }
    default:
      return null
  }
}

/** What signing in again does to the login an account already has. */
export function signInAgainNote(provider: AccountProvider): string {
  return provider === "codex"
    ? "Codex signs the current login out as soon as its sign-in starts, even if you don't finish it."
    : "The current login stays until the new sign-in finishes."
}

/** Run a provider's non-interactive sign-out with the account's profile: its output, or null when it didn't run. */
export async function signOut(acc: AccountInfo): Promise<{ code: number; out: string } | null> {
  const cmd = logoutArgv(acc.provider)
  if (!cmd || cmd.interactive) return null
  return capture(cmd.argv, accountEnv(acc), 30_000)
}

/** Settings worth carrying into a new profile. Credentials are never copied. */
const INHERIT: Record<AccountProvider, { from: () => string; entries: string[] }> = {
  claude: {
    from: () => process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"),
    entries: ["settings.json", "CLAUDE.md", "agents", "commands", "skills", "output-styles"],
  },
  codex: {
    from: () => process.env.CODEX_HOME || path.join(os.homedir(), ".codex"),
    entries: ["config.toml", "AGENTS.md", "prompts"],
  },
  opencode: { from: () => "", entries: [] },
  antigravity: { from: () => "", entries: [] },
  grok: { from: () => "", entries: [] },
  fx: { from: () => "", entries: [] },
}

export function addAccount(
  store: Store,
  provider: AccountProvider,
  label: string,
  opts: { inherit?: boolean; gateway?: string | null } = {},
): AccountInfo {
  if (!PROVIDERS.includes(provider))
    throw new ArcoError("invalid_arguments", `Unknown provider ${provider}. Use one of: ${PROVIDERS.join(", ")}.`)
  let gateway: Gateway | null = null
  if (opts.gateway) {
    if (!isGateway(opts.gateway))
      throw new ArcoError(
        "invalid_arguments",
        `Unknown gateway ${opts.gateway}. Use one of: ${GATEWAY_NAMES.join(", ")}.`,
      )
    if (!GATEWAY_PROVIDERS.includes(provider)) {
      throw new ArcoError(
        "unsupported",
        `${provider} can't run through a gateway; ${GATEWAY_PROVIDERS.join(", ")} can.`,
      )
    }
    gateway = opts.gateway
  }
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(label))
    throw new ArcoError("invalid_arguments", "Account labels use letters, digits, - and _ (at most 32).")
  if (label === "default")
    throw new ArcoError("invalid_arguments", `"default" is reserved for your normal ${provider} login.`)
  if (!PROFILE_PROVIDERS.includes(provider)) {
    throw new ArcoError(
      "unsupported",
      `${provider} can't be pointed at another profile folder, so arco runs it with your normal login only.`,
    )
  }
  const id = `${provider}:${label}`
  if (store.getAccount(id))
    throw new ArcoError("already_exists", `Account ${id} already exists.`, `arco account login ${id}`)

  const profileDir = ensureDir(paths.accountDir(provider, label))
  if (opts.inherit !== false) {
    const src = INHERIT[provider]
    const from = src.from()
    for (const entry of src.entries) {
      const s = path.join(from, entry)
      if (!from || !existsSync(s)) continue
      // Skills linked from the machine's shared folder are linked again below, not copied.
      if (entry === "skills") copyOwnSkills(s, path.join(profileDir, entry))
      else cpSync(s, path.join(profileDir, entry), { recursive: true, errorOnExist: false })
    }
  }
  if (provider === "claude") linkGlobalSkillsInto(profileDir)
  const account: AccountInfo = { id, provider, label, profileDir, createdAt: Date.now(), isDefault: false, gateway }
  store.insertAccount(account)
  return account
}

export function providerForAgent(agent: AgentKind): AccountProvider | null {
  return agent === "shell" ? null : agent
}

/**
 * Pick an account for a new session: explicit id, else the provider's default.
 * `prefer` lets the reviewer auto-pick avoid the author's account.
 */
export function resolveAccount(
  store: Store,
  agent: AgentKind,
  requested: string | null | undefined,
  busy: Map<string, number> = new Map(),
  avoid: string[] = [],
): AccountInfo | null {
  const provider = providerForAgent(agent)
  if (!provider) return null
  const accounts = store.listAccounts().filter((a) => a.provider === provider)
  if (requested && requested !== "auto") {
    const exact = accounts.find((a) => a.id === requested || a.label === requested)
    if (!exact)
      throw new ArcoError(
        "not_found",
        `No ${provider} account "${requested}".`,
        `arco account add ${provider} ${requested}`,
      )
    return exact
  }
  if (requested === "auto") {
    // A gateway account bills per token: auto picks it only when it is the default.
    const ranked = accounts
      .filter((a) => !avoid.includes(a.id) && (!a.gateway || a.isDefault))
      .sort((a, b) => (busy.get(a.id) ?? 0) - (busy.get(b.id) ?? 0) || Number(b.isDefault) - Number(a.isDefault))
    if (ranked[0]) return ranked[0]
  }
  return accounts.find((a) => a.isDefault) ?? accounts[0] ?? null
}

/**
 * The folder where an account's agent keeps its own files: Claude Code's config folder, Codex's
 * home, OpenCode's data folder, agy's home. null for agents arco doesn't read.
 */
export function agentHome(acc: AccountInfo): string | null {
  const home = os.homedir()
  const p = acc.profileDir
  switch (acc.provider) {
    case "claude":
      return p ?? process.env.CLAUDE_CONFIG_DIR ?? path.join(home, ".claude")
    case "codex":
      return p ?? process.env.CODEX_HOME ?? path.join(home, ".codex")
    case "opencode":
      return path.join(
        p ? path.join(p, "data") : (process.env.XDG_DATA_HOME ?? path.join(home, ".local", "share")),
        "opencode",
      )
    case "antigravity":
      return antigravityHome()
    case "grok":
    case "fx":
      return null
  }
}

/** The directories where each account's agent keeps its session records (for the watcher). */
export function watchRoots(store: {
  listAccounts(): AccountInfo[]
}): { provider: AccountProvider; accountId: string; dir: string }[] {
  const roots: { provider: AccountProvider; accountId: string; dir: string }[] = []
  for (const acc of store.listAccounts()) {
    const dir = agentHome(acc)
    if (dir && acc.provider !== "grok" && acc.provider !== "fx")
      roots.push({ provider: acc.provider, accountId: acc.id, dir })
  }
  return roots
}

// ---------------------------------------------------------------- who an account is signed in as

/** Run a status command with an account's profile: its exit code and both streams, or null. */
async function capture(
  argv: string[],
  env: Record<string, string>,
  timeoutMs: number,
): Promise<{ code: number; out: string } | null> {
  try {
    const r = await runCaptured(resolveArgv(argv), { env: { ...process.env, ...env }, timeoutMs })
    return { code: r.code, out: `${r.out}\n${r.err}` }
  } catch {
    return null
  }
}

/** The claims of a JSON web token, unverified: only to name the account it was issued to. */
function jwtClaims(token: unknown): Record<string, any> | null {
  if (typeof token !== "string") return null
  try {
    return JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"))
  } catch {
    return null
  }
}

const unknownStatus = (source: string): AccountStatus => ({
  signedIn: null,
  method: null,
  email: null,
  plan: null,
  org: null,
  source,
  checkedAt: Date.now(),
})

/**
 * Who an account is signed in as, from the agent's own status command run with the account's
 * profile. Anything the agent doesn't say stays null; an agent that doesn't answer gives unknown.
 */
export async function accountStatus(acc: AccountInfo): Promise<AccountStatus> {
  // A gateway account has no sign-in: its key, asked of the gateway.
  if (acc.gateway) return gatewayStatus(acc, await loadGatewayKey(acc))
  const env = accountEnv(acc)
  if (acc.provider === "claude") {
    const r = await capture(["claude", "auth", "status", "--json"], env, 15_000)
    const text = r?.out ?? ""
    const start = text.indexOf("{")
    const end = text.lastIndexOf("}")
    if (!r || start < 0 || end < start)
      return unknownStatus(
        r ? "claude auth status gave no answer arco understands" : "claude didn't answer (is it installed?)",
      )
    let j: any
    try {
      j = JSON.parse(text.slice(start, end + 1))
    } catch {
      return unknownStatus("claude auth status gave no answer arco understands")
    }
    const method =
      j.authMethod === "claude.ai"
        ? "Claude subscription"
        : j.authMethod === "console"
          ? "Anthropic Console"
          : j.apiKeySource
            ? "API key"
            : typeof j.authMethod === "string"
              ? j.authMethod
              : null
    const str = (v: unknown) => (typeof v === "string" && v ? v : null)
    return {
      signedIn: typeof j.loggedIn === "boolean" ? j.loggedIn : null,
      method: j.loggedIn ? method : null,
      email: j.loggedIn ? str(j.email) : null,
      plan: j.loggedIn ? str(j.subscriptionType) : null,
      org: j.loggedIn ? str(j.orgName) : null,
      source: "claude auth status",
      checkedAt: Date.now(),
    }
  }
  if (acc.provider === "codex") {
    const r = await capture(["codex", "login", "status"], env, 15_000)
    if (!r) return unknownStatus("codex didn't answer (is it installed?)")
    const out = r.out
    const signedIn = /not logged in/i.test(out) ? false : /logged in/i.test(out) ? true : null
    // The key itself is never kept, only how the account signs in.
    const method = !signedIn
      ? null
      : /chatgpt/i.test(out)
        ? "ChatGPT"
        : /api key/i.test(out)
          ? "API key"
          : /access token/i.test(out)
            ? "access token"
            : null
    let email: string | null = null
    let plan: string | null = null
    if (signedIn) {
      // A ChatGPT sign-in names its account and plan in the token Codex keeps (when it keeps it in a file).
      try {
        const auth = JSON.parse(readFileSync(path.join(agentHome(acc)!, "auth.json"), "utf8"))
        const claims = jwtClaims(auth?.tokens?.id_token)
        if (typeof claims?.email === "string") email = claims.email
        const p = claims?.["https://api.openai.com/auth"]?.chatgpt_plan_type
        if (typeof p === "string" && p) plan = p
      } catch {}
    }
    return { signedIn, method, email, plan, org: null, source: "codex login status", checkedAt: Date.now() }
  }
  if (acc.provider === "opencode") {
    // OpenCode keeps its sign-ins per provider in auth.json; without the file arco can't tell.
    try {
      const auth = JSON.parse(readFileSync(path.join(agentHome(acc)!, "auth.json"), "utf8"))
      const names = Object.keys(auth ?? {})
      return {
        signedIn: names.length > 0,
        method: names.length ? names.join(", ") : null,
        email: null,
        plan: null,
        org: null,
        source: "opencode auth.json",
        checkedAt: Date.now(),
      }
    } catch {
      return unknownStatus("opencode keeps its sign-ins where arco doesn't look")
    }
  }
  if (acc.provider === "grok") {
    // grok has no status command; `grok models` says whether you are logged in, and with what.
    const r = await capture(["grok", "models"], env, 20_000)
    if (!r) return unknownStatus("grok didn't answer (is it installed?)")
    const how = /logged in with (\S+?)\.?\s*$/im.exec(r.out)
    const signedIn = /not authenticated|not logged in/i.test(r.out) ? false : how ? true : null
    let email: string | null = null
    if (signedIn) {
      // Its sign-in, keyed by issuer and client, names the account.
      try {
        const auth = JSON.parse(readFileSync(path.join(grokHome(), "auth.json"), "utf8"))
        const first = Object.values(auth ?? {}).find((v: any) => typeof v?.email === "string") as
          | { email: string }
          | undefined
        email = first?.email ?? null
      } catch {}
    }
    return {
      signedIn,
      method: signedIn ? (how?.[1] ?? null) : null,
      email,
      plan: null,
      org: null,
      source: "grok models",
      checkedAt: Date.now(),
    }
  }
  return unknownStatus(`${acc.provider} signs in on its own; arco runs it with your normal login`)
}

// ---------------------------------------------------------------- carrying a conversation to another account

/** Providers whose conversations arco can move to another account: one record file each. */
export const CARRY_PROVIDERS: AccountProvider[] = ["claude", "codex"]

/** A conversation's record file under an agent's home, or null. */
export function findConversation(provider: AccountProvider, home: string, nativeId: string): string | null {
  const dirs = (dir: string) => {
    try {
      return readdirSync(dir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
    } catch {
      return []
    }
  }
  if (provider === "claude") {
    for (const slug of dirs(path.join(home, "projects"))) {
      const f = path.join(home, "projects", slug, `${nativeId}.jsonl`)
      if (existsSync(f)) return f
    }
    return null
  }
  if (provider === "codex") {
    // sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl, newest first.
    const want = `-${nativeId}.jsonl`
    const desc = (xs: string[]) => xs.sort().reverse()
    const root = path.join(home, "sessions")
    for (const y of desc(dirs(root)))
      for (const m of desc(dirs(path.join(root, y))))
        for (const d of desc(dirs(path.join(root, y, m)))) {
          const day = path.join(root, y, m, d)
          try {
            const f = readdirSync(day).find((n) => n.endsWith(want))
            if (f) return path.join(day, f)
          } catch {}
        }
    return null
  }
  return null
}

/**
 * The model provider an account's Codex runs with: its gateway's, else what its config.toml says,
 * else Codex's own default (openai).
 */
export function codexProviderOf(acc: AccountInfo): string {
  if (acc.gateway) return GATEWAYS[acc.gateway].codexProvider
  try {
    const cfg = parseToml(readFileSync(path.join(agentHome(acc)!, "config.toml"), "utf8")) as {
      model_provider?: unknown
    }
    if (typeof cfg.model_provider === "string" && cfg.model_provider) return cfg.model_provider
  } catch {}
  return "openai"
}

/**
 * A Codex rollout as if recorded with another model provider: the provider it names as the session
 * starts (session_meta) and each time its settings are applied (thread_settings_applied).
 */
function setCodexProvider(file: string, provider: string) {
  const lines = readFileSync(file, "utf8").split("\n")
  let changed = false
  const out = lines.map((line) => {
    if (!line.includes("model_provider")) return line
    let j: any
    try {
      j = JSON.parse(line)
    } catch {
      return line
    }
    if (j?.type === "session_meta" && j.payload && j.payload.model_provider !== provider)
      j.payload.model_provider = provider
    else if (j?.payload?.thread_settings?.model_provider_id && j.payload.thread_settings.model_provider_id !== provider)
      j.payload.thread_settings.model_provider_id = provider
    else return line
    changed = true
    return JSON.stringify(j)
  })
  if (changed) writeFileSync(file, out.join("\n"))
}

/** Bytes of a record file that were copied in from another account: activity skips them. */
export interface Carried {
  file: string
  from: number
  to: number
}

/**
 * Copy a conversation's record from one account's home into another's, at the same place, so the
 * agent there resumes it. A copy already there (the conversation was on this account before) is
 * replaced; only the part it didn't have counts as carried.
 */
export function carryConversation(p: {
  provider: AccountProvider
  source: string
  fromHome: string
  toHome: string
  codexProvider?: string | null
}): Carried {
  const rel = path.relative(p.fromHome, p.source)
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel))
    throw new ArcoError("invalid_state", `${p.source} is not inside ${p.fromHome}.`)
  const target = path.join(p.toHome, rel)
  if (path.resolve(target) === path.resolve(p.source))
    throw new ArcoError("invalid_state", "Both accounts keep their conversations in the same folder.")
  const before = existsSync(target) ? statSync(target).size : 0
  mkdirSync(path.dirname(target), { recursive: true })
  copyFileSync(p.source, target)
  if (p.provider === "codex" && p.codexProvider) setCodexProvider(target, p.codexProvider)
  // Claude Code keeps a conversation's sub-agent transcripts and large tool results beside it.
  if (p.provider === "claude") {
    const side = p.source.replace(/\.jsonl$/, "")
    if (existsSync(side) && statSync(side).isDirectory())
      cpSync(side, target.replace(/\.jsonl$/, ""), { recursive: true, force: true })
  }
  const size = statSync(target).size
  return { file: target, from: before <= size ? before : 0, to: size }
}

const carriedFile = () => path.join(paths.home, "carried.jsonl")

export function recordCarried(c: Carried, about: { sessionId: string; fromAccount: string; toAccount: string }) {
  ensureDir(paths.home)
  appendFileSync(carriedFile(), JSON.stringify({ ...c, ...about, at: Date.now() }) + "\n")
}

/** Every carried range, by record file (resolved; without case on Windows). */
export function loadCarried(): Map<string, [number, number][]> {
  const m = new Map<string, [number, number][]>()
  let text = ""
  try {
    text = readFileSync(carriedFile(), "utf8")
  } catch {
    return m
  }
  for (const line of text.split("\n")) {
    try {
      const c = JSON.parse(line) as Carried
      if (typeof c.file !== "string" || !(c.to > c.from)) continue
      const k = recordKey(c.file)
      const list = m.get(k) ?? []
      list.push([c.from, c.to])
      m.set(k, list)
    } catch {}
  }
  return m
}

export function recordKey(file: string) {
  const r = path.resolve(file)
  return process.platform === "win32" ? r.toLowerCase() : r
}
