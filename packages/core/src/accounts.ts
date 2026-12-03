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
 * Login runs the agent's own login flow inside an arco session, so the user signs in exactly as
 * they normally would. Each provider also has an implicit "default" account (profileDir = null)
 * that uses whatever the user is already logged in with.
 */
import os from "node:os"
import path from "node:path"
import { cpSync, existsSync } from "node:fs"
import { ensureDir, paths } from "./paths.ts"
import { antigravityHome } from "./antigravity.ts"
import { ArcoError } from "./protocol.ts"
import type { Store } from "./store.ts"
import type { AccountInfo, AccountProvider, AgentKind } from "./types.ts"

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
      store.insertAccount({ id, provider, label: "default", profileDir: null, createdAt: Date.now(), isDefault: true })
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
      return ["claude", "/login"]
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

export function addAccount(store: Store, provider: AccountProvider, label: string, opts: { inherit?: boolean } = {}): AccountInfo {
  if (!PROVIDERS.includes(provider)) throw new ArcoError("invalid_arguments", `Unknown provider ${provider}. Use one of: ${PROVIDERS.join(", ")}.`)
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(label)) throw new ArcoError("invalid_arguments", "Account labels use letters, digits, - and _ (at most 32).")
  if (label === "default") throw new ArcoError("invalid_arguments", `"default" is reserved for your normal ${provider} login.`)
  if (!PROFILE_PROVIDERS.includes(provider)) {
    throw new ArcoError("unsupported", `${provider} can't be pointed at another profile folder, so arco runs it with your normal login only.`)
  }
  const id = `${provider}:${label}`
  if (store.getAccount(id)) throw new ArcoError("already_exists", `Account ${id} already exists.`, `arco account login ${id}`)

  const profileDir = ensureDir(paths.accountDir(provider, label))
  if (opts.inherit !== false) {
    const src = INHERIT[provider]
    const from = src.from()
    for (const entry of src.entries) {
      const s = path.join(from, entry)
      if (from && existsSync(s)) cpSync(s, path.join(profileDir, entry), { recursive: true, errorOnExist: false })
    }
  }
  const account: AccountInfo = { id, provider, label, profileDir, createdAt: Date.now(), isDefault: false }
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
    if (!exact) throw new ArcoError("not_found", `No ${provider} account "${requested}".`, `arco account add ${provider} ${requested}`)
    return exact
  }
  if (requested === "auto") {
    const ranked = accounts
      .filter((a) => !avoid.includes(a.id))
      .sort((a, b) => (busy.get(a.id) ?? 0) - (busy.get(b.id) ?? 0) || Number(b.isDefault) - Number(a.isDefault))
    if (ranked[0]) return ranked[0]
  }
  return accounts.find((a) => a.isDefault) ?? accounts[0] ?? null
}

/** The directories where each account's agent keeps its session records (for the watcher). */
export function watchRoots(store: { listAccounts(): AccountInfo[] }): { provider: AccountProvider; accountId: string; dir: string }[] {
  const home = os.homedir()
  const roots: { provider: AccountProvider; accountId: string; dir: string }[] = []
  for (const acc of store.listAccounts()) {
    const p = acc.profileDir
    if (acc.provider === "claude") roots.push({ provider: "claude", accountId: acc.id, dir: p ?? process.env.CLAUDE_CONFIG_DIR ?? path.join(home, ".claude") })
    else if (acc.provider === "codex") roots.push({ provider: "codex", accountId: acc.id, dir: p ?? process.env.CODEX_HOME ?? path.join(home, ".codex") })
    else if (acc.provider === "opencode") {
      const data = p ? path.join(p, "data") : (process.env.XDG_DATA_HOME ?? path.join(home, ".local", "share"))
      roots.push({ provider: "opencode", accountId: acc.id, dir: path.join(data, "opencode") })
    } else if (acc.provider === "antigravity") roots.push({ provider: "antigravity", accountId: acc.id, dir: antigravityHome() })
  }
  return roots
}
