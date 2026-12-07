/** accounts as the daemon keeps them: gateway keys, sign-in status, plan limits, and who's busy on which. */
import type { Daemon } from "../daemon.ts"
import { ArcoError } from "../protocol.ts"
import { accountStatus } from "../accounts/status.ts"
import { GATEWAYS, loadGatewayKey } from "../accounts/gateways.ts"
import { summarizeUsage } from "../accounts/usage.ts"
import { loadUserConfig } from "../platform/config.ts"
import { LIVE_STATUSES, type AccountInfo, type AccountStatus, type UsageInfo } from "../types.ts"
import { LIMIT_UNKNOWN_HOLD_MS } from "./shared.ts"
import { probedLimits } from "./probes.ts"

/** how near an account is to its plan's limit, as far as arco knows. */
export interface AccountLimit {
  /** an agent hit the limit on it, or its agent's records show a window used up, and it hasn't reset. */
  limited: boolean
  /** when it resets, when that's known. */
  resetAt: number | null
  /** the most used of its limit windows, in percent, when its agent reports them; else null. */
  usedPercent: number | null
  /**
   * hit: an agent on it hit the limit. records: its agent's records report the windows. probe: its agent said so when
   * asked (daemon/probes.ts). unknown: none of these.
   */
  source: "hit" | "records" | "probe" | "unknown"
}

/**
 * each account's limit: what agents on it hit (until it resets), and the windows their records report or its agent
 * said when asked, whichever was read last.
 */
export function accountLimits(d: Daemon, now = Date.now()): Map<string, AccountLimit> {
  const out = new Map<string, AccountLimit>()
  const usage = summarizeUsage(d.allSessions(), { windowHours: loadUserConfig().watch.windowHours })
  const read = new Map<string, { limits: UsageInfo["limits"]; at: number; source: "records" | "probe" }>()
  for (const row of usage.accounts)
    if (row.limits?.length) read.set(row.key, { limits: row.limits, at: row.limitsAt ?? 0, source: "records" })
  for (const id of d.probes.keys()) {
    const p = probedLimits(d, id, read.get(id)?.at ?? 0)
    if (p) read.set(id, { ...p, source: "probe" })
  }
  for (const [id, r] of read) {
    const windows = (r.limits ?? []).filter((l) => !l.resetsAt || l.resetsAt > now)
    if (!windows.length) continue
    const used = Math.max(...windows.map((l) => l.usedPercent))
    const full = windows.filter((l) => l.usedPercent >= 99.5 && l.resetsAt)
    out.set(id, {
      limited: full.length > 0,
      resetAt: full.length ? Math.max(...full.map((l) => l.resetsAt!)) : null,
      usedPercent: Math.round(used),
      source: r.source,
    })
  }
  for (const [id, hit] of d.limitedAccounts) {
    const over = hit.resetAt !== null ? hit.resetAt <= now : now - hit.hitAt > LIMIT_UNKNOWN_HOLD_MS
    if (over) {
      d.limitedAccounts.delete(id)
      continue
    }
    const known = out.get(id)
    out.set(id, {
      limited: true,
      resetAt: hit.resetAt ?? known?.resetAt ?? null,
      usedPercent: known?.usedPercent ?? null,
      source: "hit",
    })
  }
  return out
}

/** the accounts that are at their plan's limit now. */
export function limitedAccountIds(d: Daemon): string[] {
  return [...accountLimits(d)].filter(([, l]) => l.limited).map(([id]) => id)
}

export async function loadGatewayKeys(d: Daemon) {
  for (const a of d.store.listAccounts()) {
    if (!a.gateway) continue
    const k = await loadGatewayKey(a)
    if (k) d.gatewayKeys.set(a.id, k.key)
  }
}

/** a gateway account runs nothing without its key: say how to give it, before anything starts. */
export function needKey(d: Daemon, a: AccountInfo | null) {
  if (a?.gateway && !d.gatewayKeys.has(a.id)) {
    throw new ArcoError(
      "no_key",
      `${a.id} runs through ${GATEWAYS[a.gateway].label} and has no key yet.`,
      `arco account key ${a.id}`,
    )
  }
}

export function statusOf(d: Daemon, a: AccountInfo, refresh: boolean): Promise<AccountStatus> {
  const hit = d.accountStatuses.get(a.id)
  if (hit && !refresh && Date.now() - hit.at < 120_000) return hit.value
  const value = accountStatus(a)
  d.accountStatuses.set(a.id, { at: Date.now(), value })
  return value
}

/** agents running on each account; a sign-in in progress isn't one. */
export function busyByAccount(d: Daemon): Map<string, number> {
  const m = new Map<string, number>()
  for (const rt of d.runtimes.values()) {
    if (rt.info.kind === "login") continue
    if (rt.info.accountId && LIVE_STATUSES.includes(rt.info.status))
      m.set(rt.info.accountId, (m.get(rt.info.accountId) ?? 0) + 1)
  }
  return m
}

/** a sign-in or sign-out still running for each account: its session id. */
export function signingIn(d: Daemon): Map<string, string> {
  const m = new Map<string, string>()
  for (const rt of d.runtimes.values()) {
    if (rt.info.kind === "login" && rt.info.accountId && rt.pty && !rt.pty.exited) m.set(rt.info.accountId, rt.info.id)
  }
  return m
}

/** Codex accounts: one by id or label, or all of them. */
export function codexAccounts(d: Daemon, id?: string | null) {
  const all = d.store.listAccounts().filter((a) => a.provider === "codex")
  if (!id) return all
  const a = all.find((x) => x.id === id || x.label === id)
  if (!a) throw new ArcoError("not_found", `No Codex account ${id}.`, "arco account ls")
  return [a]
}

/** Claude accounts whose settings get global hooks: one by id, or all of them. */
export function claudeAccounts(d: Daemon, id?: string | null) {
  const all = d.store.listAccounts().filter((a) => a.provider === "claude")
  if (!id) return all
  const a = all.find((x) => x.id === id || x.label === id)
  if (!a) throw new ArcoError("not_found", `No Claude account ${id}.`, "arco account ls")
  return [a]
}
