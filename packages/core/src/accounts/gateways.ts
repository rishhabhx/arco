/**
 * gateways: one API key for many providers' models (Vercel AI Gateway, OpenRouter).
 *
 * a gateway account is an account of Claude Code, Codex or OpenCode like any other (its own profile
 * folder, so its conversations and usage stay apart), whose agent talks to the gateway instead of
 * signing in. each agent is pointed at it the way the gateway documents for that agent:
 *
 *   Claude Code  ANTHROPIC_BASE_URL (the gateway's Anthropic Messages endpoint), the key as
 *                ANTHROPIC_AUTH_TOKEN, ANTHROPIC_API_KEY empty (a non-empty one would win), and the
 *                gateway's models offered in /model.
 *   Codex        a model provider of the gateway's (Responses API) given with -c, which reads the
 *                key from the variable it names. models are the gateway's ids (openai/gpt-…).
 *   OpenCode     its own provider for the gateway (vercel, openrouter), which reads the key from its
 *                variable. models are <provider>/<gateway model id>.
 *
 * the key is the one secret arco keeps. it lives in the system's credential store (Keychain,
 * Windows Credential Manager, libsecret) or, where there is none, in a file only the user can read
 * in the account's profile folder. it is never printed or logged, and reaches only the agents arco
 * starts with that account. whether it works, and how much credit is left, comes from the gateway
 * itself, asked with the key.
 */
import path from "node:path"
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { paths } from "../platform/paths.ts"
import { ArcoError } from "../protocol.ts"
import type { AccountInfo, AccountProvider, AccountStatus, Gateway } from "../types.ts"

interface GatewaySpec {
  label: string
  /** where it serves; ARCO_GATEWAY_ORIGIN_<NAME> points it elsewhere (a proxy of the user's, or a test). */
  origin: string
  /** the variable its key goes in, for agents that read it (Codex's env_key, OpenCode's provider). */
  keyEnv: string
  /** Claude Code's base URL: the Anthropic SDK appends /v1/messages itself. */
  claudePath: string
  /** Codex's base URL: a Responses API. */
  codexPath: string
  /** Codex's model provider and OpenCode's provider, by the names the gateway gives them. */
  codexProvider: string
  opencodeProvider: string
  /** where the user makes a key. */
  keysPage: string
}

export const GATEWAYS: Record<Gateway, GatewaySpec> = {
  vercel: {
    label: "Vercel AI Gateway",
    origin: "https://ai-gateway.vercel.sh",
    keyEnv: "AI_GATEWAY_API_KEY",
    claudePath: "/claude-code",
    codexPath: "/codex/v1",
    codexProvider: "vercel",
    opencodeProvider: "vercel",
    keysPage: "https://vercel.com/d?to=%2F%5Bteam%5D%2F%7E%2Fai-gateway&title=AI+Gateway (API keys)",
  },
  openrouter: {
    label: "OpenRouter",
    origin: "https://openrouter.ai",
    keyEnv: "OPENROUTER_API_KEY",
    claudePath: "/api",
    codexPath: "/api/v1",
    codexProvider: "openrouter",
    opencodeProvider: "openrouter",
    keysPage: "https://openrouter.ai/settings/keys",
  },
}

export const GATEWAY_NAMES = Object.keys(GATEWAYS) as Gateway[]

/** the agents that can run through a gateway. */
export const GATEWAY_PROVIDERS: AccountProvider[] = ["claude", "codex", "opencode"]

export function isGateway(name: unknown): name is Gateway {
  return typeof name === "string" && name in GATEWAYS
}

function origin(g: Gateway): string {
  return (process.env[`ARCO_GATEWAY_ORIGIN_${g.toUpperCase()}`] || GATEWAYS[g].origin).replace(/\/+$/, "")
}

// ---------------------------------------------------------------- the key

export type KeyStore = "keychain" | "file"
export interface StoredKey {
  key: string
  store: KeyStore
}

const SERVICE = "arco gateway key"
/** one entry per account and arco home, so two arco homes never share a key by accident. */
const entry = (acc: AccountInfo) => ({ service: SERVICE, name: `${acc.id} ${paths.home}` })
const keyFile = (acc: AccountInfo) => (acc.profileDir ? path.join(acc.profileDir, "gateway-key") : null)
/** ARCO_KEYSTORE=file keeps keys in files only (tests, or a system without a credential store). */
const filesOnly = () => process.env.ARCO_KEYSTORE === "file"

/** a key as typed or pasted, trimmed; one with nothing in it, or with spaces inside, is refused. */
export function cleanKey(key: unknown): string {
  const k = String(key ?? "").trim()
  if (!k) throw new ArcoError("invalid_arguments", "The key is empty.")
  if (/\s/.test(k))
    throw new ArcoError("invalid_arguments", "A key has no spaces or line breaks in it; paste only the key.")
  return k
}

export async function saveGatewayKey(acc: AccountInfo, key: string): Promise<KeyStore> {
  const k = cleanKey(key)
  const file = keyFile(acc)
  if (!filesOnly()) {
    try {
      await Bun.secrets.set({ ...entry(acc), value: k })
      if (file) rmSync(file, { force: true })
      return "keychain"
    } catch {}
  }
  if (!file) throw new ArcoError("unsupported", `${acc.id} has no profile folder to keep its key in.`)
  writeFileSync(file, k, { mode: 0o600 })
  try {
    chmodSync(file, 0o600)
  } catch {}
  return "file"
}

export async function loadGatewayKey(acc: AccountInfo): Promise<StoredKey | null> {
  if (!acc.gateway) return null
  if (!filesOnly()) {
    try {
      const v = await Bun.secrets.get(entry(acc))
      if (v) return { key: v, store: "keychain" }
    } catch {}
  }
  const file = keyFile(acc)
  if (file && existsSync(file)) {
    const v = readFileSync(file, "utf8").trim()
    if (v) return { key: v, store: "file" }
  }
  return null
}

export async function forgetGatewayKey(acc: AccountInfo): Promise<void> {
  if (!filesOnly()) {
    try {
      await Bun.secrets.delete(entry(acc))
    } catch {}
  }
  const file = keyFile(acc)
  if (file) rmSync(file, { force: true })
}

// ---------------------------------------------------------------- pointing an agent at it

/** the variables that send an account's agent to its gateway with its key. */
export function gatewayEnv(acc: AccountInfo, key: string): Record<string, string> {
  if (!acc.gateway) return {}
  const g = GATEWAYS[acc.gateway]
  if (acc.provider === "claude") {
    return {
      ANTHROPIC_BASE_URL: origin(acc.gateway) + g.claudePath,
      ANTHROPIC_AUTH_TOKEN: key,
      ANTHROPIC_API_KEY: "",
      CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: "1",
    }
  }
  return { [g.keyEnv]: key }
}

/** Codex's model provider for a gateway, as -c overrides (they win over the profile's config.toml). */
export function codexGatewayArgs(gw: Gateway): string[] {
  const g = GATEWAYS[gw]
  const p = g.codexProvider
  const s = JSON.stringify
  const table = `{ name = ${s(g.label)}, base_url = ${s(origin(gw) + g.codexPath)}, env_key = ${s(g.keyEnv)}, wire_api = "responses" }`
  return ["-c", `model_provider=${s(p)}`, "-c", `model_providers.${p}=${table}`]
}

/** OpenCode names a gateway's models <provider>/<model>; a model given without it gets it. */
export function opencodeGatewayModel(gw: Gateway, model: string): string {
  const p = GATEWAYS[gw].opencodeProvider
  return model.startsWith(`${p}/`) ? model : `${p}/${model}`
}

// ---------------------------------------------------------------- whether the key works

const dollars = (v: unknown) => {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN
  return Number.isFinite(n) ? `$${n.toFixed(2)}` : null
}

/**
 * whether an account's key works and what credit is left, asked of the gateway with the key:
 * Vercel's GET /v1/credits (the team's balance), OpenRouter's GET /api/v1/key (the key's limit and
 * spend). a gateway that can't be reached leaves it unknown.
 */
export async function gatewayStatus(
  acc: AccountInfo,
  stored: StoredKey | null,
  timeoutMs = 10_000,
): Promise<AccountStatus> {
  const gw = acc.gateway!
  const g = GATEWAYS[gw]
  const base = { email: null, org: null, checkedAt: Date.now() }
  if (!stored) return { ...base, signedIn: false, method: null, plan: null, source: `no ${g.label} key yet` }
  const where = stored.store === "keychain" ? "key in the system's credential store" : "key in the profile folder"
  const url = gw === "vercel" ? `${origin(gw)}/v1/credits` : `${origin(gw)}/api/v1/key`
  const method = `${g.label} key`
  let res: Response
  try {
    res = await fetch(url, {
      headers: { Authorization: `Bearer ${stored.key}` },
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (e) {
    return {
      ...base,
      signedIn: null,
      method,
      plan: null,
      source: `${where}; ${g.label} didn't answer (${(e as Error).name === "TimeoutError" ? "timed out" : "unreachable"})`,
    }
  }
  const asked = `${where}, checked with ${new URL(url).pathname}`
  if (res.status === 401 || res.status === 403)
    return {
      ...base,
      signedIn: false,
      method,
      plan: null,
      source: `${g.label} refused the key (${res.status}); ${where}`,
    }
  if (!res.ok)
    return { ...base, signedIn: null, method, plan: null, source: `${g.label} answered ${res.status}; ${where}` }
  let j: any = null
  try {
    j = await res.json()
  } catch {}
  let plan: string | null = null
  if (gw === "vercel") {
    const balance = dollars(j?.balance)
    const pass = dollars(j?.token_pass?.remaining)
    plan =
      [balance ? `${balance} credit` : null, pass ? `${pass} token pass` : null].filter(Boolean).join(" + ") || null
  } else {
    const d = j?.data ?? {}
    const left = dollars(d.limit_remaining)
    const cap = dollars(d.limit)
    plan =
      left && cap
        ? `${left} of ${cap} left${d.limit_reset ? ` (${d.limit_reset})` : ""}`
        : dollars(d.usage)
          ? `${dollars(d.usage)} used`
          : null
  }
  return { ...base, signedIn: true, method, plan, source: asked }
}
