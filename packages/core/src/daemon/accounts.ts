/** Accounts as the daemon keeps them: gateway keys, sign-in status, and who's busy on which. */
import type { Daemon } from "../daemon.ts"
import { ArcoError } from "../protocol.ts"
import { accountStatus } from "../accounts/accounts.ts"
import { GATEWAYS, loadGatewayKey } from "../accounts/gateways.ts"
import { LIVE_STATUSES, type AccountInfo, type AccountStatus } from "../types.ts"

export async function loadGatewayKeys(d: Daemon) {
  for (const a of d.store.listAccounts()) {
    if (!a.gateway) continue
    const k = await loadGatewayKey(a)
    if (k) d.gatewayKeys.set(a.id, k.key)
  }
}

/** A gateway account runs nothing without its key: say how to give it, before anything starts. */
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

/** Agents running on each account; a sign-in in progress isn't one. */
export function busyByAccount(d: Daemon): Map<string, number> {
  const m = new Map<string, number>()
  for (const rt of d.runtimes.values()) {
    if (rt.info.kind === "login") continue
    if (rt.info.accountId && LIVE_STATUSES.includes(rt.info.status))
      m.set(rt.info.accountId, (m.get(rt.info.accountId) ?? 0) + 1)
  }
  return m
}

/** A sign-in or sign-out still running for each account: its session id. */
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
