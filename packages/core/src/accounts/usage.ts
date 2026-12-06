/**
 * usage totals by provider, account and session, built only from what each agent records itself.
 *
 *  - A total is only as good as its weakest part: reported + counted reads "counted", anything with
 *    an estimate reads "estimated".
 *  - Sessions without data are counted, never treated as zero: `withTokens < sessions` means the
 *    total is a lower bound.
 *  - Plan limits are per account, so they appear on account rows only, from that account's most
 *    recent reading.
 *  - A conversation switched to another account carries its record along, so its totals keep
 *    growing across accounts. Each switch notes the totals so far; each account gets what the
 *    conversation used while it had it, and only the limits read while it had it.
 */
import type { Provenance, SessionInfo, UsageInfo } from "../types.ts"

type Tokens = NonNullable<UsageInfo["tokens"]>

export interface UsageRow {
  key: string
  sessions: number
  /** sessions whose token counts are known; fewer than `sessions` makes `tokens` a lower bound. */
  withTokens: number
  tokens: Tokens | null
  tokensSource: Provenance
  /** sessions whose cost is known. */
  withCost: number
  costUSD: number | null
  costSource: Provenance
  models: string[]
  limits: UsageInfo["limits"]
  limitsSource: Provenance
  limitsAt: number | null
  plan: string | null
}

export interface UsageSummary {
  /** what the numbers cover. */
  scope: string
  total: UsageRow
  providers: UsageRow[]
  accounts: UsageRow[]
  sessions: (UsageRow & { id: string; title: string; agent: string; accountId: string | null; external: boolean })[]
}

const STRENGTH: Record<Provenance, number> = { reported: 3, counted: 2, estimated: 1, unknown: 0 }

function weakest(sources: Provenance[]): Provenance {
  const known = sources.filter((s) => s !== "unknown")
  if (!known.length) return "unknown"
  return known.reduce((a, b) => (STRENGTH[b] < STRENGTH[a] ? b : a))
}

function addTokens(a: Tokens | null, b: Tokens): Tokens {
  if (!a) return { ...b }
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    reasoning: a.reasoning + b.reasoning,
  }
}

function minusTokens(a: Tokens, b: Tokens | null): Tokens {
  if (!b) return { ...a }
  const d = (x: number, y: number) => Math.max(0, x - y)
  return {
    input: d(a.input, b.input),
    output: d(a.output, b.output),
    cacheRead: d(a.cacheRead, b.cacheRead),
    cacheWrite: d(a.cacheWrite, b.cacheWrite),
    reasoning: d(a.reasoning, b.reasoning),
  }
}

const knownTokens = (u: UsageInfo | null) => (u?.tokens && u.tokensSource !== "unknown" ? u.tokens : null)
const knownCost = (u: UsageInfo | null) =>
  typeof u?.costUSD === "number" && u.costSource !== "unknown" ? u.costUSD : null
const readAt = (u: UsageInfo) => u.limitsAt ?? u.updatedAt

/**
 * what a conversation used between two readings of its totals, with the limits read in [from, to).
 * `later` null: the record had nothing yet. undefined: not known.
 */
function between(
  later: UsageInfo | null | undefined,
  earlier: UsageInfo | null,
  from: number,
  to: number,
): UsageInfo | undefined {
  if (later === undefined) return undefined
  if (later === null) {
    const t = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 }
    return {
      model: null,
      tokens: t,
      tokensSource: "counted",
      costUSD: null,
      costSource: "unknown",
      costNote: null,
      limits: null,
      limitsSource: "unknown",
      plan: null,
      updatedAt: from,
    }
  }
  const lt = knownTokens(later)
  const lc = knownCost(later)
  const tokens = lt ? minusTokens(lt, knownTokens(earlier)) : null
  const cost = lc === null ? null : Math.max(0, lc - (knownCost(earlier) ?? 0))
  const own = Boolean(later.limits?.length) && readAt(later) >= from && readAt(later) < to
  return {
    ...later,
    tokens,
    tokensSource: tokens ? later.tokensSource : "unknown",
    costUSD: cost,
    costSource: cost === null ? "unknown" : later.costSource,
    limits: own ? later.limits : null,
    limitsSource: own ? later.limitsSource : "unknown",
    limitsAt: own ? readAt(later) : null,
    plan: own ? later.plan : null,
  }
}

/** two shares of one conversation that went to the same account. */
function together(a: UsageInfo | undefined, b: UsageInfo | undefined): UsageInfo | undefined {
  if (!a || !b) return a ?? b
  const ta = knownTokens(a)
  const tb = knownTokens(b)
  const ca = knownCost(a)
  const cb = knownCost(b)
  const newer = readAt(b) >= readAt(a) && b.limits?.length ? b : a.limits?.length ? a : b
  return {
    ...b,
    model: b.model ?? a.model,
    tokens: ta && tb ? addTokens(ta, tb) : (ta ?? tb),
    tokensSource: weakest([ta ? a.tokensSource : "unknown", tb ? b.tokensSource : "unknown"]),
    costUSD: ca === null && cb === null ? null : (ca ?? 0) + (cb ?? 0),
    costSource: weakest([ca === null ? "unknown" : a.costSource, cb === null ? "unknown" : b.costSource]),
    limits: newer.limits,
    limitsSource: newer.limitsSource,
    limitsAt: newer.limits?.length ? readAt(newer) : null,
    plan: newer.plan,
  }
}

interface Switch {
  at: number
  from: string | null
  to: string | null
  /** the conversation's totals when it left `from` (null: nothing recorded yet). */
  usage?: UsageInfo | null
}

/**
 * a session's usage per account it ran on, in the order it had them. one share for a session that
 * never changed account, or whose switches predate the totals being noted (all of it goes to the
 * account it is on).
 */
export function accountShares(s: SessionInfo): Share[] {
  const current = s.accountId ?? `${s.agent}:unknown`
  const now = s.meta.usage as UsageInfo | undefined
  const moves = ((s.meta.switches as Switch[] | undefined) ?? []).filter((w) => w.from && w.to && w.from !== w.to)
  if (!moves.length || moves.some((w) => w.usage === undefined))
    return [{ accountKey: current, usage: now, partial: false }]
  const shares = new Map<string, { usage: UsageInfo | undefined; partial: boolean }>()
  const add = (key: string, u: UsageInfo | undefined) => {
    const prev = shares.get(key)
    if (!prev) return shares.set(key, { usage: u, partial: false })
    // a known share and an unknown one together are a lower bound.
    const mixed = Boolean(knownTokens(prev.usage ?? null)) !== Boolean(knownTokens(u ?? null))
    shares.set(key, { usage: together(prev.usage, u), partial: prev.partial || mixed })
  }
  let earlier: UsageInfo | null = null
  let from = Number.NEGATIVE_INFINITY
  for (const m of moves) {
    add(m.from!, between(m.usage, earlier, from, m.at))
    earlier = m.usage ?? null
    from = m.at
  }
  add(current, between(now, earlier, from, Number.POSITIVE_INFINITY))
  return [...shares].map(([accountKey, v]) => ({ accountKey, ...v }))
}

export interface Share {
  accountKey: string
  usage: UsageInfo | undefined
  /** part of what it adds up is unknown: its numbers are a lower bound. */
  partial: boolean
}

interface Item {
  id: string
  usage: UsageInfo | undefined
  partial?: boolean
}

function row(key: string, items: Item[], withLimits: boolean): UsageRow {
  let tokens: Tokens | null = null
  let cost: number | null = null
  let withTokens = 0
  let withCost = 0
  const tokenSources: Provenance[] = []
  const costSources: Provenance[] = []
  const models = new Set<string>()
  let latest: UsageInfo | null = null
  for (const s of items) {
    const u = s.usage
    if (!u) continue
    if (u.model) models.add(u.model)
    if (u.tokens && u.tokensSource !== "unknown") {
      tokens = addTokens(tokens, u.tokens)
      if (!s.partial) withTokens++
      tokenSources.push(u.tokensSource)
    }
    if (typeof u.costUSD === "number" && u.costSource !== "unknown") {
      cost = (cost ?? 0) + u.costUSD
      if (!s.partial) withCost++
      costSources.push(u.costSource)
    }
    if (withLimits && u.limits?.length && (!latest || readAt(u) > readAt(latest))) latest = u
  }
  return {
    key,
    sessions: items.length,
    withTokens,
    tokens,
    tokensSource: weakest(tokenSources),
    withCost,
    costUSD: cost,
    costSource: weakest(costSources),
    models: [...models].sort(),
    limits: latest?.limits ?? null,
    limitsSource: latest ? latest.limitsSource : "unknown",
    limitsAt: latest ? readAt(latest) : null,
    plan: latest?.plan ?? null,
  }
}

function groupBy<T>(items: T[], key: (s: T) => string) {
  const m = new Map<string, T[]>()
  for (const s of items) {
    const k = key(s)
    m.set(k, [...(m.get(k) ?? []), s])
  }
  return m
}

const whole = (s: SessionInfo): Item => ({ id: s.id, usage: s.meta.usage as UsageInfo | undefined })

/** shells and logins use no model; everything else counts, with or without data. */
export function summarizeUsage(
  all: SessionInfo[],
  opts: { repoPath?: string | null; windowHours?: number } = {},
): UsageSummary {
  const sessions = all.filter(
    (s) => s.agent !== "shell" && s.kind !== "login" && (!opts.repoPath || s.repoPath === opts.repoPath),
  )
  const scope = [
    opts.repoPath ? `sessions in ${opts.repoPath}` : "every session arco knows about",
    `(arco's own, plus agents started elsewhere that were active in the last ${opts.windowHours ?? 12}h)`,
  ].join(" ")
  const shares = sessions.flatMap((s) => accountShares(s).map((p) => ({ id: s.id, ...p })))
  return {
    scope,
    total: row("total", sessions.map(whole), false),
    providers: [...groupBy(sessions, (s) => s.agent)]
      .map(([k, v]) => row(k, v.map(whole), false))
      .sort((a, b) => a.key.localeCompare(b.key)),
    accounts: [...groupBy(shares, (p) => p.accountKey)]
      .map(([k, v]) => row(k, v, true))
      .sort((a, b) => a.key.localeCompare(b.key)),
    sessions: sessions.map((s) => {
      // the whole conversation, with the plan limits of the account it is on now.
      const mine = accountShares(s).find((p) => p.accountKey === (s.accountId ?? `${s.agent}:unknown`))?.usage
      const r = row(s.id, [whole(s)], false)
      const l = row(s.id, [{ id: s.id, usage: mine }], true)
      return {
        ...r,
        limits: l.limits,
        limitsSource: l.limitsSource,
        limitsAt: l.limitsAt,
        plan: l.plan,
        id: s.id,
        title: s.title,
        agent: s.agent,
        accountId: s.accountId,
        external: s.kind === "external",
      }
    }),
  }
}

export function formatCount(n: number): string {
  if (n < 1000) return String(n)
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`
  return `${(n / 1_000_000).toFixed(n < 10_000_000 ? 2 : 1)}M`
}

/** "12.4k in · 3.1k out" with "≥" when some sessions have no data; "unknown" when none do. */
export function formatTokens(r: Pick<UsageRow, "tokens" | "withTokens" | "sessions">): string {
  if (!r.tokens) return "unknown"
  const t = r.tokens
  const lower = r.withTokens < r.sessions ? "≥" : ""
  const cache = t.cacheRead + t.cacheWrite ? ` · ${formatCount(t.cacheRead + t.cacheWrite)} cache` : ""
  return `${lower}${formatCount(t.input)} in · ${formatCount(t.output)} out${cache}`
}

export function formatCost(r: Pick<UsageRow, "costUSD" | "withCost" | "sessions" | "costSource">): string {
  if (r.costUSD === null) return "unknown"
  const lower = r.withCost < r.sessions ? "≥" : ""
  const approx = r.costSource === "estimated" ? "~" : ""
  return `${lower}${approx}$${r.costUSD.toFixed(2)}${r.costSource === "estimated" ? " est." : ""}`
}

export function formatLimits(r: Pick<UsageRow, "limits">, now = Date.now()): string {
  if (!r.limits?.length) return "-"
  return r.limits
    .map((l) => {
      // a window that has reset since the reading no longer has that usage.
      if (l.resetsAt && l.resetsAt <= now) return `${l.name} reset since last reading`
      const mins = l.resetsAt ? Math.max(1, Math.round((l.resetsAt - now) / 60000)) : null
      const reset =
        mins === null
          ? ""
          : ` (resets in ${mins < 60 ? `${mins}m` : mins < 2880 ? `${Math.round(mins / 60)}h` : `${Math.round(mins / 1440)}d`})`
      return `${l.name} ${Math.round(l.usedPercent)}%${reset}`
    })
    .join(" · ")
}
