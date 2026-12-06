/**
 * multiple accounts per provider.
 *
 * arco never handles provider tokens. an account is a profile directory, and the agent CLI is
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
 * a gateway account (Claude Code, Codex or OpenCode through Vercel AI Gateway or OpenRouter) is a
 * profile like the others whose agent uses the gateway with an API key instead of signing in: the
 * one secret arco keeps (gateways.ts).
 *
 * login runs the agent's own login flow inside an arco session, so the user signs in exactly as
 * they normally would. each provider also has an implicit "default" account (profileDir = null)
 * that uses whatever the user is already logged in with.
 *
 * who an account is signed in as is in status.ts; moving a conversation to another account, in
 * carry.ts.
 */
import os from "node:os"
import path from "node:path"
import { cpSync, existsSync } from "node:fs"
import { ensureDir, paths } from "../platform/paths.ts"
import { antigravityHome } from "../agents/antigravity.ts"
import { resolveArgv } from "../agents/adapters.ts"
import { ArcoError } from "../protocol.ts"
import type { Store } from "../platform/store.ts"
import { copyOwnSkills, linkGlobalSkillsInto } from "../skills/skills.ts"
import { GATEWAY_NAMES, GATEWAY_PROVIDERS, isGateway } from "./gateways.ts"
import type { AccountInfo, AccountProvider, AgentKind, Gateway } from "../types.ts"
import { capture as runCaptured } from "../platform/capture.ts"

export const PROVIDERS: AccountProvider[] = ["claude", "codex", "opencode", "antigravity", "grok", "fx"]

/** providers whose agent can be pointed at a profile folder, so they can have more than one account. */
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

/** the command that signs a profile in, run inside an arco session so the user can complete it. */
export function loginArgv(provider: AccountProvider): string[] {
  switch (provider) {
    case "claude":
      return ["claude", "auth", "login"]
    case "codex":
      return ["codex", "login"]
    case "opencode":
      return ["opencode", "auth", "login"]
    case "antigravity":
      // no login command: starting it signs in.
      return ["agy"]
    case "grok":
      return ["grok", "login"]
    case "fx":
      return ["fx", "login"]
  }
}

/**
 * the command that signs an account out, and whether it asks anything (then it runs in a session,
 * like a sign-in). null: arco can't sign this provider out.
 */
export function logoutArgv(provider: AccountProvider): { argv: string[]; interactive: boolean } | null {
  switch (provider) {
    case "claude":
      return { argv: ["claude", "auth", "logout"], interactive: false }
    case "codex":
      return { argv: ["codex", "logout"], interactive: false }
    case "opencode":
      // without arguments it asks which saved sign-in to remove.
      return { argv: ["opencode", "auth", "logout"], interactive: true }
    case "grok":
      return { argv: ["grok", "logout"], interactive: false }
    default:
      return null
  }
}

/** what signing in again does to the login an account already has. */
export function signInAgainNote(provider: AccountProvider): string {
  return provider === "codex"
    ? "Codex signs the current login out as soon as its sign-in starts, even if you don't finish it."
    : "The current login stays until the new sign-in finishes."
}

/** run a provider's non-interactive sign-out with the account's profile: its output, or null when it didn't run. */
export async function signOut(acc: AccountInfo): Promise<{ code: number; out: string } | null> {
  const cmd = logoutArgv(acc.provider)
  if (!cmd || cmd.interactive) return null
  return runAndRead(cmd.argv, accountEnv(acc), 30_000)
}

/** settings worth carrying into a new profile. credentials are never copied. */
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
      // skills linked from the machine's shared folder are linked again below, not copied.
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
 * pick an account for a new session: explicit id, else the provider's default.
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
    // a gateway account bills per token: auto picks it only when it is the default.
    const ranked = accounts
      .filter((a) => !avoid.includes(a.id) && (!a.gateway || a.isDefault))
      .sort((a, b) => (busy.get(a.id) ?? 0) - (busy.get(b.id) ?? 0) || Number(b.isDefault) - Number(a.isDefault))
    if (ranked[0]) return ranked[0]
  }
  return accounts.find((a) => a.isDefault) ?? accounts[0] ?? null
}

/**
 * the folder where an account's agent keeps its own files: Claude Code's config folder, Codex's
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

/** the directories where each account's agent keeps its session records (for the watcher). */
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

/** runs an agent's command with an account's profile: its exit code and both streams, or null. */
export async function runAndRead(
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
