/**
 * Codex's own hooks in arco's Codex sessions: exact status (a prompt taken, a permission asked for,
 * a turn ended or cut short), where `notify` reports only turn ends.
 *
 * arco gives them as -c flags as it starts Codex, so they exist only in its own sessions and nothing
 * is written to the user's config. Codex runs a hook only once the user has reviewed and trusted
 * that exact definition, and keeps that in the config.toml of its home, under
 * [hooks.state."<source>:<event>:<group>:<handler>"] with `trusted_hash`, a sha256 of the
 * definition. arco never writes that trust. it reads it, and gives its hooks only to an account that
 * trusts them, so no session stops on Codex's review; trusting them is one review per account, in
 * Codex itself (`arco hooks install --agent codex` opens it).
 *
 * Codex runs hook commands with PowerShell on Windows and sh elsewhere. they run in the background
 * (`async`): Codex never waits on arco. Esc ends a turn with Interrupt instead of Stop, and a turn
 * that fails on an API error ends with neither (the records say so).
 */
import path from "node:path"
import os from "node:os"
import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { parse as parseToml } from "smol-toml"
import { shellQuote } from "../platform/paths.ts"
import { codexGatewayArgs } from "../accounts/gateways.ts"
import type { Gateway } from "../types.ts"

export const CODEX_HOOK_EVENTS = ["SessionStart", "UserPromptSubmit", "PermissionRequest", "Stop", "Interrupt"] as const
export type CodexHookEvent = (typeof CODEX_HOOK_EVENTS)[number]

const SNAKE: Record<CodexHookEvent, string> = {
  SessionStart: "session_start",
  UserPromptSubmit: "user_prompt_submit",
  PermissionRequest: "permission_request",
  Stop: "stop",
  Interrupt: "interrupt",
}
// seconds. Codex caps Interrupt's at 3, and the hash is of the capped value.
const TIMEOUT: Record<CodexHookEvent, number> = {
  SessionStart: 30,
  UserPromptSubmit: 30,
  PermissionRequest: 30,
  Stop: 30,
  Interrupt: 3,
}

interface Handler {
  type: "command"
  command: string
  timeout: number
  async: boolean
}

/** the shell command Codex runs for one event: `arco hook codex <event>`, quoted for its shell. */
export function codexHookCommand(
  hookArgv: string[],
  event: CodexHookEvent,
  platform: NodeJS.Platform = process.platform,
): string {
  const argv = [...hookArgv, "hook", "codex", event]
  if (platform === "win32") return `& ${argv.map((a) => `'${a.replace(/'/g, "''")}'`).join(" ")}`
  return argv.map(shellQuote).join(" ")
}

function handler(hookArgv: string[], event: CodexHookEvent): Handler {
  return { type: "command", command: codexHookCommand(hookArgv, event), timeout: TIMEOUT[event], async: true }
}

/** the -c flags that give Codex arco's hooks. */
export function codexHookArgs(hookArgv: string[]): string[] {
  const out: string[] = []
  for (const e of CODEX_HOOK_EVENTS) {
    const h = handler(hookArgv, e)
    // TOML basic strings take JSON's escapes.
    out.push(
      "-c",
      `hooks.${e}=[{ hooks = [{ type = "command", command = ${JSON.stringify(h.command)}, timeout = ${h.timeout}, async = ${h.async} }] }]`,
    )
  }
  return out
}

/**
 * Codex with arco's hooks and nothing to do: it opens on its review of them, for the user to trust
 * them. its folder (arco's home) is trusted for this run only, so the review is all it asks.
 */
export function codexReviewArgv(hookArgv: string[], cwd: string, gateway: Gateway | null): string[] {
  const folder = process.platform === "win32" ? cwd.toLowerCase() : cwd
  const key = folder.includes("'") ? JSON.stringify(folder) : `'${folder}'`
  return [
    "codex",
    "-c",
    "check_for_update_on_startup=false",
    ...(gateway ? codexGatewayArgs(gateway) : []),
    "-c",
    `projects={ ${key} = { trust_level = "trusted" } }`,
    ...codexHookArgs(hookArgv),
  ]
}

function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical)
  if (v && typeof v === "object")
    return Object.fromEntries(
      Object.keys(v)
        .sort()
        .map((k) => [k, canonical((v as Record<string, unknown>)[k])]),
    )
  return v
}

/** the hash Codex keeps for a trusted hook: sha256 of its definition as compact JSON, keys sorted. */
export function codexHookHash(event: CodexHookEvent, h: Handler): string {
  return (
    "sha256:" +
    createHash("sha256")
      .update(JSON.stringify(canonical({ event_name: SNAKE[event], hooks: [h] })))
      .digest("hex")
  )
}

/** the Codex home an account uses: its own profile, else the user's. */
export function codexHome(profileDir: string | null): string {
  return profileDir ?? process.env.CODEX_HOME ?? path.join(os.homedir(), ".codex")
}

/**
 * trusted: Codex runs all of arco's hooks. untrusted: not reviewed yet. changed: trusted as they
 * were (another arco, or this one at another path), so Codex would ask again. disabled: the user
 * turned one off in Codex's /hooks.
 */
export type CodexHooksState = "trusted" | "untrusted" | "changed" | "disabled"

export interface CodexHooksTrust {
  /** Codex's config file, where it keeps what's trusted. */
  file: string
  state: CodexHooksState
  /** arco's hooks this home trusts, of `total`. */
  trusted: number
  total: number
  error: string | null
}

/** whether a Codex home trusts arco's hooks as this arco would give them. reads only. */
export function codexHooksTrust(home: string, hookArgv: string[]): CodexHooksTrust {
  const file = path.join(home, "config.toml")
  const total = CODEX_HOOK_EVENTS.length
  let table: Record<string, { trusted_hash?: unknown; enabled?: unknown }> = {}
  if (existsSync(file)) {
    try {
      table = ((parseToml(readFileSync(file, "utf8")) as any)?.hooks?.state ?? {}) as typeof table
    } catch (e) {
      return {
        file,
        state: "untrusted",
        trusted: 0,
        total,
        error: `config.toml doesn't parse: ${(e as Error).message}`,
      }
    }
  }
  let trusted = 0
  let disabled = false
  let changed = false
  for (const e of CODEX_HOOK_EVENTS) {
    const want = codexHookHash(e, handler(hookArgv, e))
    // hooks given as -c flags have "<root><session-flags>/config.toml" as their source.
    const mine = Object.entries(table).filter(
      ([k]) => k.endsWith(`config.toml:${SNAKE[e]}:0:0`) && /[\\/]<session-flags>[\\/]config\.toml:/.test(k),
    )
    const same = mine.find(([, v]) => v?.trusted_hash === want)
    if (same && same[1].enabled === false) disabled = true
    else if (same) trusted++
    else if (mine.length) changed = true
  }
  const state: CodexHooksState =
    trusted === total ? "trusted" : disabled ? "disabled" : changed ? "changed" : "untrusted"
  return { file, state, trusted, total, error: null }
}
