/**
 * Usage totals by provider, account and session, built only from what each agent records itself.
 *
 *  - A total is only as good as its weakest part: reported + counted reads "counted", anything with
 *    an estimate reads "estimated".
 *  - Sessions without data are counted, never treated as zero: `withTokens < sessions` means the
 *    total is a lower bound.
 *  - Plan limits are per account, so they appear on account rows only, from that account's most
 *    recent reading.
 */
import type { Provenance, SessionInfo, UsageInfo } from "./types.ts"

type Tokens = NonNullable<UsageInfo["tokens"]>

export interface UsageRow {
  key: string
  sessions: number
  /** Sessions whose token counts are known; fewer than `sessions` makes `tokens` a lower bound. */
  withTokens: number
  tokens: Tokens | null
  tokensSource: Provenance
  /** Sessions whose cost is known. */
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
  /** What the numbers cover. */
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

function row(key: string, items: SessionInfo[], withLimits: boolean): UsageRow {
  let tokens: Tokens | null = null
  let cost: number | null = null
  let withTokens = 0
  let withCost = 0
  const tokenSources: Provenance[] = []
  const costSources: Provenance[] = []
  const models = new Set<string>()
  let latest: UsageInfo | null = null
  for (const s of items) {
    const u = s.meta.usage as UsageInfo | undefined
    if (!u) continue
    if (u.model) models.add(u.model)
    if (u.tokens && u.tokensSource !== "unknown") {
      tokens = addTokens(tokens, u.tokens)
      withTokens++
      tokenSources.push(u.tokensSource)
    }
    if (typeof u.costUSD === "number" && u.costSource !== "unknown") {
      cost = (cost ?? 0) + u.costUSD
      withCost++
      costSources.push(u.costSource)
    }
    if (withLimits && u.limits?.length && (!latest || u.updatedAt > latest.updatedAt)) latest = u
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
    limitsAt: latest?.updatedAt ?? null,
    plan: latest?.plan ?? null,
  }
}

function groupBy(items: SessionInfo[], key: (s: SessionInfo) => string) {
  const m = new Map<string, SessionInfo[]>()
  for (const s of items) {
    const k = key(s)
    m.set(k, [...(m.get(k) ?? []), s])
  }
  return m
}

/** Shells and logins use no model; everything else counts, with or without data. */
export function summarizeUsage(all: SessionInfo[], opts: { repoPath?: string | null; windowHours?: number } = {}): UsageSummary {
  const sessions = all.filter((s) => s.agent !== "shell" && s.kind !== "login" && (!opts.repoPath || s.repoPath === opts.repoPath))
  const scope = [
    opts.repoPath ? `sessions in ${opts.repoPath}` : "every session arco knows about",
    `(arco's own, plus agents started elsewhere that were active in the last ${opts.windowHours ?? 12}h)`,
  ].join(" ")
  const byAccount = (s: SessionInfo) => s.accountId ?? `${s.agent}:unknown`
  return {
    scope,
    total: row("total", sessions, false),
    providers: [...groupBy(sessions, (s) => s.agent)].map(([k, v]) => row(k, v, false)).sort((a, b) => a.key.localeCompare(b.key)),
    accounts: [...groupBy(sessions, byAccount)].map(([k, v]) => row(k, v, true)).sort((a, b) => a.key.localeCompare(b.key)),
    sessions: sessions.map((s) => ({
      ...row(s.id, [s], true),
      id: s.id,
      title: s.title,
      agent: s.agent,
      accountId: s.accountId,
      external: s.kind === "external",
    })),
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
      // A window that has reset since the reading no longer has that usage.
      if (l.resetsAt && l.resetsAt <= now) return `${l.name} reset since last reading`
      const mins = l.resetsAt ? Math.max(1, Math.round((l.resetsAt - now) / 60000)) : null
      const reset = mins === null ? "" : ` (resets in ${mins < 60 ? `${mins}m` : mins < 2880 ? `${Math.round(mins / 60)}h` : `${Math.round(mins / 1440)}d`})`
      return `${l.name} ${Math.round(l.usedPercent)}%${reset}`
    })
    .join(" · ")
}
