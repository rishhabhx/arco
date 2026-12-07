/**
 * what each account's agent says about the account when asked directly (accounts/probe.ts): its email, plan, limits
 * and models. asked when a screen wants them and the last answer is older than PROBE_FRESH_MS, never more often than
 * PROBE_MIN_MS; one probe per account at a time. nothing is asked while no one looks.
 */
import type { Daemon } from "../daemon.ts"
import { canProbe, probeAccount } from "../accounts/probe.ts"
import type { AccountInfo, AccountProbe, UsageInfo } from "../types.ts"
import { log } from "./shared.ts"
import { refreshAntigravityLimits } from "./hooks.ts"

/** ARCO_PROBE=0: no agent is asked (tests, which must never run the user's agents). */
export const probesOn = () => process.env.ARCO_PROBE !== "0"

/** an answer this old is asked again when a screen wants it. */
export const PROBE_FRESH_MS = 5 * 60_000
/** an account is asked at most this often, even when asked to refresh. */
export const PROBE_MIN_MS = 20_000

export interface ProbeState {
  probe: AccountProbe | null
  pending: Promise<AccountProbe | null> | null
  askedAt: number
}

function stateOf(d: Daemon, id: string): ProbeState {
  let s = d.probes.get(id)
  if (!s) d.probes.set(id, (s = { probe: null, pending: null, askedAt: 0 }))
  return s
}

/** asks one account now (or joins the probe running); keeps what an earlier probe found when this one fails. */
export function probeNow(d: Daemon, a: AccountInfo): Promise<AccountProbe | null> {
  const s = stateOf(d, a.id)
  if (s.pending) return s.pending
  if (Date.now() - s.askedAt < PROBE_MIN_MS) return Promise.resolve(s.probe)
  s.askedAt = Date.now()
  s.pending = probeAccount(a)
    .then((p) => {
      if (!p) return s.probe
      // a failed probe keeps what's known, saying why it couldn't refresh.
      s.probe = p.error && s.probe && !p.email && !p.limits ? { ...s.probe, error: p.error } : p
      if (p.error) log(`probe ${a.id}: ${p.error}`)
      return s.probe
    })
    .catch(() => s.probe)
    .finally(() => {
      s.pending = null
    })
  return s.pending
}

/**
 * the probes there are, by account id. stale ones are asked again: `wait` waits for them (a refresh the user asked
 * for), otherwise they're asked in the background and the next call has them.
 */
export async function accountProbes(
  d: Daemon,
  opts: { ids?: string[]; refresh?: boolean; wait?: boolean } = {},
): Promise<Record<string, AccountProbe>> {
  if (!probesOn()) return {}
  const accounts = d.store.listAccounts().filter((a) => canProbe(a) && (!opts.ids || opts.ids.includes(a.id)))
  const now = Date.now()
  const asking: Promise<unknown>[] = []
  for (const a of accounts) {
    const s = stateOf(d, a.id)
    if (opts.refresh || !s.probe || now - s.probe.at > PROBE_FRESH_MS) asking.push(probeNow(d, a))
  }
  if (opts.wait) await Promise.allSettled(asking)
  const out: Record<string, AccountProbe> = {}
  for (const a of accounts) {
    const p = d.probes.get(a.id)?.probe
    if (p) out[a.id] = p
  }
  // Antigravity signs in once and says its limits with `agy usage`, which the daemon reads after turns: asked here
  // too, at most every ten minutes, so its account shows them like the others.
  const agy = d.store.listAccounts().find((a) => a.provider === "antigravity" && (!opts.ids || opts.ids.includes(a.id)))
  if (agy) {
    refreshAntigravityLimits(d)
    if (d.agyLimits.limits?.length)
      out[agy.id] = {
        email: null,
        org: null,
        plan: null,
        limits: d.agyLimits.limits,
        models: null,
        source: "agy usage",
        at: d.agyLimits.at,
        error: null,
      }
  }
  return out
}

/** an account's limits as its probe last read them, when that's newer than `than`. */
export function probedLimits(
  d: Daemon,
  id: string,
  than = 0,
): { limits: NonNullable<UsageInfo["limits"]>; at: number } | null {
  const p = d.probes.get(id)?.probe
  if (!p?.limits?.length || p.at <= than) return null
  return { limits: p.limits, at: p.at }
}
