/** the Activity reports: work over time, tokens and cost, per project, reviews and merges, and the year's calendar. */
import { isInside, sessionHome } from "../coordination/projects.ts"
import type { AccountProvider, AgentKind, ProjectInfo, SessionInfo } from "../types.ts"
import {
  type TokenParts,
  type RecordActivity,
  type ActivityEvent,
  type ActivitySeries,
  type ModelUsage,
  type ActivityReport,
  type ActivityHistory,
  dayKey,
  lastDays,
  noTokens,
  addParts,
} from "./activity-model.ts"

// ---------------------------------------------------------------- the report

/** where a record's work belongs: the arco session it is, else its folder (worktrees beside a repo count as the repo). */
export function homeOf(rec: RecordActivity, byNative: Map<string, SessionInfo>): string | null {
  const s = rec.nativeId ? byNative.get(rec.nativeId) : undefined
  if (s) return sessionHome(s)
  if (!rec.cwd) return null
  const m = /^(.*?)\.arco[\\/]/.exec(rec.cwd)
  return m ? m[1]! : rec.cwd
}

export function buildActivity(input: {
  days: number
  now?: number
  records: RecordActivity[]
  sessions: SessionInfo[]
  events: ActivityEvent[]
  projects: ProjectInfo[]
  accounts: { id: string; provider: AccountProvider; label: string }[]
}): ActivityReport {
  const days = lastDays(input.days, input.now)
  const index = new Map(days.map((d, i) => [d, i]))
  const zeros = () => days.map(() => 0)
  const series = (key: string, label: string, agent: AgentKind | null): ActivitySeries => ({
    key,
    label,
    agent,
    prompts: zeros(),
    turns: zeros(),
    tokens: zeros(),
  })
  const add = (sr: ActivitySeries, rec: RecordActivity) => {
    for (const [day, c] of rec.days) {
      const i = index.get(day)
      if (i === undefined) continue
      sr.prompts[i]! += c.prompts
      sr.turns[i]! += c.turns
      sr.tokens[i]! += c.tokens
    }
  }
  const byNative = new Map(input.sessions.filter((s) => s.agentSessionId).map((s) => [s.agentSessionId!, s]))

  const agents = new Map<string, ActivitySeries>()
  const models = new Map<string, ModelUsage & { parts: TokenParts }>()
  const accounts = new Map<string, ActivitySeries>()
  const projects = new Map<string, ActivitySeries>()
  // deepest project first, so a project inside another gets its own work.
  const projectList = [...input.projects].sort((a, b) => b.path.length - a.path.length)
  const projectOf = (home: string | null) => (home ? projectList.find((p) => isInside(p.path, home)) : undefined)
  for (const rec of input.records) {
    // a record read for a longer window may have no work in this one: it adds nothing, not a line at zero.
    if (![...rec.days.keys()].some((d) => index.has(d))) continue
    if (!agents.has(rec.agent)) agents.set(rec.agent, series(rec.agent, rec.agent, rec.agent))
    add(agents.get(rec.agent)!, rec)
    for (const [model, byDay] of rec.models) {
      const key = `${rec.agent} ${model}`
      let m = models.get(key)
      if (!m)
        models.set(
          key,
          (m = {
            agent: rec.agent,
            model,
            tokens: zeros(),
            input: 0,
            output: 0,
            cacheRead: null,
            cacheWrite: null,
            parts: noTokens(),
          }),
        )
      for (const [day, t] of byDay) {
        const i = index.get(day)
        if (i === undefined) continue
        m.tokens[i]! += t.total
        addParts(m.parts, t)
      }
    }
    if (!accounts.has(rec.accountId)) {
      const acc = input.accounts.find((a) => a.id === rec.accountId)
      accounts.set(
        rec.accountId,
        series(rec.accountId, acc ? `${acc.provider}:${acc.label}` : rec.accountId, rec.agent),
      )
    }
    add(accounts.get(rec.accountId)!, rec)
    const p = projectOf(homeOf(rec, byNative))
    if (p) {
      if (!projects.has(p.id)) projects.set(p.id, series(p.id, p.name, null))
      add(projects.get(p.id)!, rec)
    }
  }

  // OpenCode's records hold totals only: its days are unknown, not zero.
  const notes: string[] = []
  const opencodeSeen = input.sessions.some(
    (s) => s.agent === "opencode" && (s.lastActivityAt ?? s.createdAt) >= new Date(days[0]! + "T00:00:00").getTime(),
  )
  if (opencodeSeen) {
    const unknown = () => days.map(() => null)
    agents.set("opencode", {
      key: "opencode",
      label: "opencode",
      agent: "opencode",
      prompts: unknown(),
      turns: unknown(),
      tokens: unknown(),
    })
    notes.push("OpenCode: per-day numbers unknown (its records keep session totals only).")
  }
  for (const [kind, label] of [
    ["grok", "Grok Build"],
    ["fx", "fx"],
  ] as const) {
    const seen = input.sessions.some(
      (s) => s.agent === kind && (s.lastActivityAt ?? s.createdAt) >= new Date(days[0]! + "T00:00:00").getTime(),
    )
    if (!seen) continue
    const unknown = () => days.map(() => null)
    agents.set(kind, { key: kind, label: kind, agent: kind, prompts: unknown(), turns: unknown(), tokens: unknown() })
    notes.push(`${label}: per-day numbers unknown (arco doesn't read its records yet).`)
  }
  notes.push("Tokens leave out cache reads. Cost is each account's total from the agents' own reports.")

  // cost and plan limits: the latest the agents reported, per account, over sessions active in the window.
  const start = new Date(days[0]! + "T00:00:00").getTime()
  const costs = new Map<string, { cost: number | null; source: string; limits: any }>()
  for (const s of input.sessions) {
    if ((s.lastActivityAt ?? s.createdAt) < start || !s.accountId) continue
    const u: any = s.meta.usage
    if (!u) continue
    const c = costs.get(s.accountId) ?? { cost: null, source: "unknown", limits: null }
    if (typeof u.costUSD === "number") {
      c.cost = (c.cost ?? 0) + u.costUSD
      c.source = u.costSource ?? "reported"
    }
    if (u.limits?.length && (!c.limits || (u.updatedAt ?? 0) > (c.limits.updatedAt ?? 0)))
      c.limits = { limits: u.limits, updatedAt: u.updatedAt }
    costs.set(s.accountId, c)
  }

  const reviews = { requested: zeros(), approved: zeros(), changesRequested: zeros(), merges: zeros(), prs: zeros() }
  for (const e of input.events) {
    const i = index.get(dayKey(e.ts))
    if (i === undefined) continue
    if (e.type === "review_requested") reviews.requested[i]!++
    else if (e.type === "review_ready") (e.verdict === "approve" ? reviews.approved : reviews.changesRequested)[i]!++
    else if (e.type === "merge" && e.status === "merged") reviews.merges[i]!++
    else if (e.type === "pr" && e.status !== "dry-run") reviews.prs[i]!++
  }

  const live = (p: ProjectInfo) => {
    const c = { working: 0, waiting: 0, attention: 0 }
    for (const s of input.sessions) {
      if (!isInside(p.path, sessionHome(s)) || s.done) continue
      if (s.status === "working" || s.status === "starting") c.working++
      else if (s.status === "waiting") s.attention ? c.attention++ : c.waiting++
    }
    return c
  }
  const total = (sr: ActivitySeries) =>
    sr.prompts.reduce<number>((n, v) => n + (v ?? 0), 0) + sr.tokens.reduce<number>((n, v) => n + (v ?? 0), 0)
  const sized = (m: TokenParts) => m.total + (m.cacheRead ?? 0)
  return {
    days,
    byAgent: [...agents.values()],
    byModel: [...models.values()]
      .filter((m) => sized(m.parts) > 0)
      .sort((a, b) => b.parts.total - a.parts.total || sized(b.parts) - sized(a.parts))
      .map(({ parts, ...m }) => ({
        ...m,
        input: parts.input,
        output: parts.output,
        cacheRead: parts.cacheRead,
        cacheWrite: parts.cacheWrite,
      })),
    byAccount: [...accounts.entries()].map(([id, sr]) => ({
      ...sr,
      accountId: id,
      costUSD: costs.get(id)?.cost ?? null,
      costSource: costs.get(id)?.source ?? "unknown",
      limits: costs.get(id)?.limits?.limits ?? null,
    })),
    byProject: input.projects
      .map((p) => ({ ...(projects.get(p.id) ?? series(p.id, p.name, null)), projectId: p.id, live: live(p) }))
      .sort((a, b) => total(b) - total(a)),
    reviews,
    notes,
  }
}

/** the history over the last `days` days (a year by default) of the records already read. */
export function buildHistory(input: { records: RecordActivity[]; days?: number; now?: number }): ActivityHistory {
  const r = buildActivity({
    days: input.days ?? 365,
    now: input.now,
    records: input.records,
    sessions: [],
    events: [],
    projects: [],
    accounts: [],
  })
  const across = (k: "prompts" | "turns" | "tokens") =>
    r.days.map((_, i) => r.byAgent.reduce((n, a) => n + (a[k][i] ?? 0), 0))
  const prompts = across("prompts")
  const turns = across("turns")
  const tokens = across("tokens")
  const worked = r.days.map((_, i) => prompts[i]! + turns[i]! + tokens[i]! > 0)
  let longestStreak = 0
  let run = 0
  for (const w of worked) longestStreak = Math.max(longestStreak, (run = w ? run + 1 : 0))
  let currentStreak = 0
  let i = worked.length - 1
  if (i >= 0 && !worked[i]) i-- // today without work yet doesn't end the streak
  while (i >= 0 && worked[i--]) currentStreak++
  const window = new Set(r.days)
  const conversations = input.records.filter((rec) =>
    [...rec.days].some(([d, c]) => window.has(d) && c.prompts + c.turns + c.tokens > 0),
  ).length
  const first = worked.indexOf(true)
  return {
    days: r.days,
    prompts,
    turns,
    tokens,
    first: first < 0 ? null : r.days[first]!,
    activeDays: worked.filter(Boolean).length,
    longestStreak,
    currentStreak,
    conversations,
    byModel: r.byModel,
  }
}
