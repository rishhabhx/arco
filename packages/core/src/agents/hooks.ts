/**
 * global Claude Code hooks for agents arco didn't start (other terminals, editor windows). their
 * records already give status; hooks add what records can't: the exact moment a turn starts or
 * ends and when a permission prompt is waiting.
 *
 *  - only entries arco wrote are touched (their command ends in "--external"); the user's own hooks
 *    and every other setting stay as they are.
 *  - the file is backed up before the first change, and a file that isn't valid JSON is left alone.
 *  - inside arco's own sessions these hooks exit at once: per-session hooks already report there.
 */
import path from "node:path"
import os from "node:os"
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { renameRetryingSync } from "../platform/fsretry.ts"
import { ArcoError } from "../protocol.ts"
import { portablePath, shellQuote } from "../platform/paths.ts"
import type { AccountInfo } from "../types.ts"

export const HOOK_EVENTS = ["SessionStart", "UserPromptSubmit", "Stop", "Notification", "SessionEnd"] as const

export interface HookFileStatus {
  account: string
  file: string
  exists: boolean
  /** events with an arco entry. */
  installed: string[]
  /** arco entries that run a different arco than this one (moved or reinstalled). */
  stale: string[]
  /** hooks of the user's own in the same file, kept as they are. */
  others: number
  error: string | null
}

export function claudeSettingsFile(account: AccountInfo): string {
  const dir = account.profileDir ?? process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), ".claude")
  return path.join(dir, "settings.json")
}

export function externalHookCommand(hookArgv: string[], event: string) {
  return [...hookArgv.map((a) => shellQuote(portablePath(a))), "hook", "claude", event, "--external"].join(" ")
}

const isArco = (h: any) => typeof h?.command === "string" && / hook claude \w+ --external$/.test(h.command)

function readSettings(file: string): { data: Record<string, any>; exists: boolean } {
  if (!existsSync(file)) return { data: {}, exists: false }
  const text = readFileSync(file, "utf8")
  if (!text.trim()) return { data: {}, exists: true }
  try {
    const data = JSON.parse(text)
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("not a JSON object")
    return { data, exists: true }
  } catch (e) {
    throw new ArcoError("invalid_settings", `${file} isn't valid JSON (${(e as Error).message}); arco won't change it.`)
  }
}

function writeSettings(file: string, data: Record<string, any>) {
  mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.arco-tmp`
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n")
  renameRetryingSync(tmp, file)
}

/** remove arco's entries from a hooks object, dropping groups and events left empty. */
function stripArco(hooks: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = {}
  for (const [event, groups] of Object.entries(hooks ?? {})) {
    if (!Array.isArray(groups)) {
      out[event] = groups
      continue
    }
    const kept = groups
      .map((g: any) => (Array.isArray(g?.hooks) ? { ...g, hooks: g.hooks.filter((h: any) => !isArco(h)) } : g))
      .filter((g: any) => !Array.isArray(g?.hooks) || g.hooks.length > 0)
    if (kept.length) out[event] = kept
  }
  return out
}

export function hookStatus(account: AccountInfo, hookArgv: string[]): HookFileStatus {
  const file = claudeSettingsFile(account)
  const base: HookFileStatus = {
    account: account.id,
    file,
    exists: existsSync(file),
    installed: [],
    stale: [],
    others: 0,
    error: null,
  }
  let data: Record<string, any>
  try {
    data = readSettings(file).data
  } catch (e) {
    return { ...base, error: (e as Error).message }
  }
  for (const [event, groups] of Object.entries(data.hooks ?? {})) {
    if (!Array.isArray(groups)) continue
    for (const g of groups) {
      for (const h of Array.isArray(g?.hooks) ? g.hooks : []) {
        if (!isArco(h)) base.others++
        else {
          base.installed.push(event)
          if (h.command !== externalHookCommand(hookArgv, event)) base.stale.push(event)
        }
      }
    }
  }
  return base
}

export function installHooks(account: AccountInfo, hookArgv: string[]): HookFileStatus & { backup: string | null } {
  const file = claudeSettingsFile(account)
  const { data, exists } = readSettings(file)
  let backup: string | null = null
  if (exists) {
    backup = `${file}.arco-backup`
    // keep the first backup: it is the file as it was before arco ever touched it.
    if (!existsSync(backup)) copyFileSync(file, backup)
  }
  const hooks = stripArco(data.hooks ?? {})
  for (const event of HOOK_EVENTS) {
    hooks[event] = [
      ...(hooks[event] ?? []),
      { hooks: [{ type: "command", command: externalHookCommand(hookArgv, event), timeout: 10 }] },
    ]
  }
  writeSettings(file, { ...data, hooks })
  return { ...hookStatus(account, hookArgv), backup }
}

export function uninstallHooks(account: AccountInfo, hookArgv: string[]): HookFileStatus {
  const file = claudeSettingsFile(account)
  const { data, exists } = readSettings(file)
  if (!exists) return hookStatus(account, hookArgv)
  const hooks = stripArco(data.hooks ?? {})
  const next = { ...data }
  if (Object.keys(hooks).length) next.hooks = hooks
  else delete next.hooks
  writeSettings(file, next)
  return hookStatus(account, hookArgv)
}
