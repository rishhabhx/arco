/**
 * Activity over time: prompts, finished turns and tokens per day, by agent, account, model and
 * project, plus reviews, merges and pull requests; and a longer history of the days with work.
 *
 * Per-day work comes from the records the agents keep (Claude Code transcripts, Codex rollouts,
 * Antigravity transcripts), read incrementally like the watcher does; arco's own events add reviews, merges and pull
 * requests. OpenCode's records hold session totals only, so its per-day numbers are unknown and
 * say so. Tokens leave out cache reads, which would dwarf everything else.
 *
 * The scan runs in the process that shows the graphs (dashboard or CLI), never in the daemon, so
 * reading a few hundred megabytes of transcripts never holds up an agent's terminal.
 *
 * A conversation switched to another account has its record copied there; the copied bytes
 * ("carried", see accounts.ts) are read for their running totals but counted only once, for the
 * account that did the work.
 *
 * The agents delete old records (Claude Code removes transcripts after 30 days unless told
 * otherwise), so what a scan reads is also kept in arco's home: a record that is gone is counted
 * from there, and so are the days before the window a record was last read for.
 */
import path from "node:path"
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
  type Stats,
} from "node:fs"
import { isInside, sessionHome } from "../coordination/projects.ts"
import type { AccountProvider, AgentKind, ProjectInfo, SessionInfo } from "../types.ts"
import { antigravityConversationCwd, antigravityTranscript, parseAgyStep } from "../agents/antigravity.ts"
import { recordKey } from "../accounts/accounts.ts"
import { renameRetryingSync } from "../platform/fsretry.ts"
import { readLines } from "./lines.ts"

export interface DayCounts {
  prompts: number
  turns: number
  tokens: number
}

/**
 * Tokens by kind. `total` is what the graphs count: everything but cache reads. A kind an agent's
 * records don't give is null.
 */
export interface TokenParts {
  total: number
  input: number
  output: number
  cacheRead: number | null
  cacheWrite: number | null
}

/** One agent conversation's work per day, from its record file. */
export interface RecordActivity {
  file: string
  agent: "claude" | "codex" | "antigravity"
  accountId: string
  nativeId: string | null
  cwd: string | null
  days: Map<string, DayCounts>
  /** Tokens per model per day; "unknown" where the record doesn't name the model. */
  models: Map<string, Map<string, TokenParts>>
}

export interface ActivityEvent {
  sessionId: string
  ts: number
  type: "review_requested" | "review_ready" | "merge" | "pr"
  verdict?: string | null
  status?: string | null
}

export interface ActivitySeries {
  key: string
  label: string
  agent: AgentKind | null
  /** One value per day, oldest first; null where the day's number isn't known. */
  prompts: (number | null)[]
  turns: (number | null)[]
  tokens: (number | null)[]
}

/** One model's tokens over the window, for one agent. */
export interface ModelUsage {
  agent: AgentKind
  model: string
  /** Tokens per day (cache reads left out, as in the other graphs), oldest first. */
  tokens: number[]
  input: number
  output: number
  cacheRead: number | null
  cacheWrite: number | null
}

export interface ActivityReport {
  /** Local dates (YYYY-MM-DD), oldest first. */
  days: string[]
  byAgent: ActivitySeries[]
  /** Every model that used tokens in the window, most tokens first. */
  byModel: ModelUsage[]
  byAccount: (ActivitySeries & {
    accountId: string
    costUSD: number | null
    costSource: string
    limits: SessionInfo["meta"]["usage"] | null
  })[]
  byProject: (ActivitySeries & { projectId: string; live: { working: number; waiting: number; attention: number } })[]
  reviews: { requested: number[]; approved: number[]; changesRequested: number[]; merges: number[]; prs: number[] }
  /** What isn't known and why, shown under the graphs. */
  notes: string[]
}

/** A longer view of the work: every agent's work per day, and what the days add up to. */
export interface ActivityHistory {
  /** Local dates (YYYY-MM-DD), oldest first, ending today. */
  days: string[]
  /** Every agent's work per day, together. */
  prompts: number[]
  turns: number[]
  tokens: number[]
  /**
   * The first day the records have work on, or null when they have none. The days before it are
   * unknown rather than idle: the agents remove old records.
   */
  first: string | null
  /** Days with any work. */
  activeDays: number
  longestStreak: number
  /** Days with work in a row up to today, or up to yesterday while today has none yet. */
  currentStreak: number
  /** Agent conversations with any work over the days. */
  conversations: number
  /** Every model over the days, most tokens first. */
  byModel: ModelUsage[]
}

export const dayKey = (ms: number) => {
  const d = new Date(ms)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`
}

export function lastDays(n: number, now = Date.now()): string[] {
  const out: string[] = []
  const d = new Date(now)
  d.setHours(12, 0, 0, 0) // midday: DST shifts never skip or repeat a date
  for (let i = n - 1; i >= 0; i--) out.push(dayKey(d.getTime() - i * 86_400_000))
  return out
}

const yieldNow = () => new Promise<void>((r) => setTimeout(r, 0))
/** How much a scan reads before it lets the dashboard draw. */
const CHUNK = 4 * 1024 * 1024

function textOfUserMessage(m: any): boolean {
  const c = m?.content
  if (typeof c === "string") return c.trim().length > 0 && !c.startsWith("<command-") && !c.startsWith("<local-command")
  return Array.isArray(c) && c.some((b: any) => b?.type === "text")
}

interface FileState {
  rec: RecordActivity
  /** The start of the window it was read for: a wider window reads it again. */
  since: number
  /** Just past the last whole line read. */
  offset: number
  /** Claude: tokens per message id (a message is written more than once as it streams). */
  messages: Map<string, { day: string; model: string; parts: TokenParts }>
  /** Codex: the last running totals, to turn totals into per-day amounts, and the model in use. */
  last: TokenParts
  model: string | null
  /** Claude: message ids first seen in carried lines, counted for the account they came from. */
  carriedMessages: Set<string>
}

const noTokens = (): TokenParts => ({ total: 0, input: 0, output: 0, cacheRead: null, cacheWrite: null })
/** Adds b into a; a kind stays unknown only while neither knows it. */
function addParts(a: TokenParts, b: TokenParts) {
  a.total += b.total
  a.input += b.input
  a.output += b.output
  if (b.cacheRead !== null) a.cacheRead = (a.cacheRead ?? 0) + b.cacheRead
  if (b.cacheWrite !== null) a.cacheWrite = (a.cacheWrite ?? 0) + b.cacheWrite
}
function addModel(rec: RecordActivity, model: string, day: string, p: TokenParts) {
  let byDay = rec.models.get(model)
  if (!byDay) rec.models.set(model, (byDay = new Map()))
  let t = byDay.get(day)
  if (!t) byDay.set(day, (t = noTokens()))
  addParts(t, p)
}

/** A record as arco keeps it: its numbers per day and per model per day, and where it was. */
interface SavedRecord {
  file: string
  agent: RecordActivity["agent"]
  accountId: string
  nativeId: string | null
  cwd: string | null
  days: Record<string, [prompts: number, turns: number, tokens: number]>
  models: Record<
    string,
    Record<string, [total: number, input: number, output: number, cacheRead: number | null, cacheWrite: number | null]>
  >
}

/** The format is in the name, so an older arco never replaces a newer file (and loses its records). */
export const ACTIVITY_HISTORY_FILE = "activity-history-v1.json"

/** The saved records by recordKey; a file that can't be read is set aside, never overwritten. */
function readSaved(file: string): Map<string, SavedRecord> {
  if (!existsSync(file)) return new Map()
  try {
    const j = JSON.parse(readFileSync(file, "utf8"))
    return new Map(Object.entries((j?.records ?? {}) as Record<string, SavedRecord>))
  } catch {
    try {
      renameSync(file, `${file}.unreadable-${Date.now()}`)
    } catch {}
    return new Map()
  }
}

function savedToRecord(r: SavedRecord): RecordActivity {
  const models = new Map<string, Map<string, TokenParts>>()
  for (const [model, byDay] of Object.entries(r.models)) {
    models.set(
      model,
      new Map(
        Object.entries(byDay).map(([day, [total, input, output, cacheRead, cacheWrite]]) => [
          day,
          { total, input, output, cacheRead, cacheWrite },
        ]),
      ),
    )
  }
  const days = new Map(
    Object.entries(r.days).map(([day, [prompts, turns, tokens]]) => [day, { prompts, turns, tokens }]),
  )
  return { file: r.file, agent: r.agent, accountId: r.accountId, nativeId: r.nativeId, cwd: r.cwd, days, models }
}

const latestDay = (r: SavedRecord) => Object.keys(r.days).reduce((a, b) => (b > a ? b : a), "")

export interface ScannerOptions {
  /** Where to keep what was read, so the work stays in the history after an agent deletes its record. */
  historyFile?: string
  /** Kept records with no work in this many days are dropped (default 400: the year's calendar and a margin). */
  keepDays?: number
}

/** Reads the agents' record files incrementally; keep one per process and call scan() again. */
export class ActivityScanner {
  private files = new Map<string, FileState>()
  private saved: Map<string, SavedRecord> | null = null
  /** Kept records this process changed or dropped since it last saved. */
  private changed = new Set<string>()
  private dropped = new Set<string>()
  /** Kept records whose file is known to be gone. */
  private gone = new Set<string>()

  constructor(private opts: ScannerOptions = {}) {}

  /** `carried`: byte ranges per record file (by recordKey) copied in from another account. */
  async scan(
    roots: { provider: AccountProvider; accountId: string; dir: string }[],
    days: number,
    now = Date.now(),
    carried?: Map<string, [number, number][]>,
  ): Promise<RecordActivity[]> {
    const since = new Date(lastDays(days, now)[0]! + "T00:00:00").getTime()
    if (this.opts.historyFile && !this.saved) this.saved = readSaved(this.opts.historyFile)
    const seen = new Set<string>()
    for (const root of roots) {
      const list =
        root.provider === "claude"
          ? claudeFiles(root.dir)
          : root.provider === "codex"
            ? codexFiles(root.dir, days, now)
            : root.provider === "antigravity"
              ? agyFiles(root.dir)
              : []
      for (const file of list) {
        let st: Stats
        try {
          st = statSync(file)
        } catch {
          continue
        }
        if (st.mtimeMs < since) continue
        seen.add(file)
        let s = this.files.get(file)
        if (!s || st.size < s.offset || since < s.since) {
          s = {
            rec: {
              file,
              agent: root.provider as RecordActivity["agent"],
              accountId: root.accountId,
              nativeId: null,
              cwd: null,
              days: new Map(),
              models: new Map(),
            },
            since,
            offset: 0,
            messages: new Map(),
            last: noTokens(),
            model: null,
            carriedMessages: new Set(),
          }
          this.files.set(file, s)
        }
        if (s.rec.agent === "antigravity" && !s.rec.cwd) {
          // <home>/brain/<conversation>/.system_generated/logs/<transcript>; the folder is in its store.
          s.rec.nativeId = path.basename(path.dirname(path.dirname(path.dirname(file))))
          s.rec.cwd = antigravityConversationCwd(root.dir, s.rec.nativeId)
        }
        const read = s.offset
        await this.read(s, st.size, since, carried?.get(recordKey(file)) ?? null)
        if (this.saved && (s.offset !== read || !this.saved.has(recordKey(file)))) this.remember(s, since)
      }
    }
    for (const f of this.files.keys()) if (!seen.has(f)) this.files.delete(f)
    const out = [...this.files.values()].map((s) => s.rec)
    if (this.saved) {
      out.push(...this.keptRecords(seen, since, now))
      this.save()
    }
    return out
  }

  /** Keeps a record's numbers; days before this read's window stay as an earlier, wider read found them. */
  private remember(s: FileState, since: number) {
    const key = recordKey(s.rec.file)
    const prev = this.saved!.get(key)
    const before = (day: string) => new Date(day + "T00:00:00").getTime() < since
    const days: SavedRecord["days"] = {}
    const models: SavedRecord["models"] = {}
    if (prev) {
      for (const [day, c] of Object.entries(prev.days)) if (before(day)) days[day] = c
      for (const [model, byDay] of Object.entries(prev.models)) {
        for (const [day, t] of Object.entries(byDay)) if (before(day)) (models[model] ??= {})[day] = t
      }
    }
    for (const [day, c] of s.rec.days) days[day] = [c.prompts, c.turns, c.tokens]
    for (const [model, byDay] of s.rec.models) {
      for (const [day, t] of byDay)
        (models[model] ??= {})[day] = [t.total, t.input, t.output, t.cacheRead, t.cacheWrite]
    }
    // A record without work (only tool output, or nothing yet) has nothing to keep.
    if (!Object.keys(days).length) return
    const { file, agent, accountId, nativeId, cwd } = s.rec
    this.saved!.set(key, { file, agent, accountId, nativeId, cwd, days, models })
    this.changed.add(key)
    this.dropped.delete(key)
    this.gone.delete(key)
  }

  /** Kept records whose file the agent has deleted, with work in the window; drops the ones too old to keep. */
  private keptRecords(seen: Set<string>, since: number, now: number): RecordActivity[] {
    const live = new Set([...seen].map(recordKey))
    const first = dayKey(since)
    const oldest = dayKey(now - (this.opts.keepDays ?? 400) * 86_400_000)
    const out: RecordActivity[] = []
    for (const [key, r] of this.saved!) {
      if (latestDay(r) < oldest) {
        this.saved!.delete(key)
        this.changed.delete(key)
        this.dropped.add(key)
        continue
      }
      if (live.has(key) || latestDay(r) < first) continue
      // Still there, only outside the window or not listed: its own read counts it.
      if (!this.gone.has(key)) {
        if (existsSync(r.file)) continue
        this.gone.add(key)
      }
      out.push(savedToRecord(r))
    }
    return out
  }

  /** Writes the kept records, merged with what another process (a second dashboard) saved meanwhile. */
  private save() {
    const file = this.opts.historyFile
    if (!file || (!this.changed.size && !this.dropped.size)) return
    try {
      const disk = readSaved(file)
      for (const key of this.changed) disk.set(key, this.saved!.get(key)!)
      for (const key of this.dropped) disk.delete(key)
      mkdirSync(path.dirname(file), { recursive: true })
      const tmp = `${file}.${process.pid}.tmp`
      writeFileSync(tmp, JSON.stringify({ version: 1, records: Object.fromEntries(disk) }))
      renameRetryingSync(tmp, file)
      this.saved = disk
      this.changed.clear()
      this.dropped.clear()
    } catch {
      // The history is a convenience; a failed write is tried again after the next scan.
    }
  }

  private async read(s: FileState, size: number, since: number, carried: [number, number][] | null) {
    for (;;) {
      const r = readLines(
        s.rec.file,
        s.offset,
        size,
        (line, at) => {
          const count = !carried?.some(([from, to]) => at >= from && at < to)
          if (s.rec.agent === "claude") claudeLine(s, line, since, count)
          else if (s.rec.agent === "codex") codexLine(s, line, since, count)
          else agyLine(s, line, since)
        },
        CHUNK,
      )
      s.offset = r.end
      if (!r.more) break
      await yieldNow()
    }
    if (s.rec.agent === "claude") {
      // Tokens per day and per model from the final size of each message.
      for (const d of s.rec.days.values()) d.tokens = 0
      s.rec.models = new Map()
      for (const [id, m] of s.messages) {
        if (s.carriedMessages.has(id)) continue
        bump(s.rec, m.day).tokens += m.parts.total
        addModel(s.rec, m.model, m.day, m.parts)
      }
    }
  }
}

function bump(rec: RecordActivity, day: string): DayCounts {
  let d = rec.days.get(day)
  if (!d) rec.days.set(day, (d = { prompts: 0, turns: 0, tokens: 0 }))
  return d
}

function claudeLine(s: FileState, line: string, since: number, count = true) {
  if (!line) return
  // Tool results are most of a transcript's bytes and never a typed prompt or a turn's end.
  if (line.includes('"tool_use_id"') && !line.includes('"type":"assistant"')) return
  let j: any
  try {
    j = JSON.parse(line)
  } catch {
    return
  }
  if (j.sessionId && !s.rec.nativeId) s.rec.nativeId = j.sessionId
  if (j.cwd && !s.rec.cwd) s.rec.cwd = j.cwd
  if (!count && j.type === "assistant" && j.message?.id) s.carriedMessages.add(j.message.id)
  const ts = j.timestamp ? Date.parse(j.timestamp) : NaN
  if (!count || !Number.isFinite(ts) || ts < since) return
  const day = dayKey(ts)
  if (j.type === "user" && !j.isSidechain && !j.isMeta && textOfUserMessage(j.message)) bump(s.rec, day).prompts++
  else if (j.type === "system" && j.subtype === "turn_duration" && !j.isSidechain) bump(s.rec, day).turns++
  else if (j.type === "assistant" && j.message?.id && j.message.usage) {
    const u = j.message.usage
    const input = u.input_tokens ?? 0
    const output = u.output_tokens ?? 0
    const cacheWrite = u.cache_creation_input_tokens ?? 0
    const parts = {
      total: input + cacheWrite + output,
      input,
      output,
      cacheRead: u.cache_read_input_tokens ?? 0,
      cacheWrite,
    }
    s.messages.set(j.message.id, {
      day,
      model: typeof j.message.model === "string" && j.message.model ? j.message.model : "unknown",
      parts,
    })
  }
}

function codexLine(s: FileState, line: string, since: number, count = true) {
  if (!line) return
  let j: any
  try {
    j = JSON.parse(line)
  } catch {
    return
  }
  const p = j.payload ?? {}
  if (j.type === "session_meta") {
    s.rec.nativeId = p.id ?? p.session_id ?? s.rec.nativeId
    s.rec.cwd = p.cwd ?? s.rec.cwd
    return
  }
  // Each turn names the model it runs with.
  if (j.type === "turn_context") {
    if (typeof p.model === "string" && p.model) s.model = p.model
    return
  }
  if (j.type !== "event_msg") return
  const ts = Date.parse(j.timestamp ?? "")
  // Carried lines move the running totals on without counting them here.
  const inWindow = count && Number.isFinite(ts) && ts >= since
  const day = inWindow ? dayKey(ts) : null
  // Every prompt starts a task (current Codex writes no user_message event).
  if (p.type === "task_started" && day) bump(s.rec, day).prompts++
  else if (p.type === "task_complete" && day) bump(s.rec, day).turns++
  else if (p.type === "token_count" && p.info?.total_token_usage) {
    const t = p.info.total_token_usage
    // Codex counts cached input inside input_tokens.
    const cached = t.cached_input_tokens ?? 0
    const input = Math.max(0, (t.input_tokens ?? 0) - cached)
    const output = t.output_tokens ?? 0
    const now: TokenParts = {
      total: input + output,
      input,
      output,
      cacheRead: cached,
      cacheWrite: typeof t.cache_write_input_tokens === "number" ? t.cache_write_input_tokens : null,
    }
    const grew = (a: number | null, b: number | null) => (a === null ? null : Math.max(0, a - (b ?? 0)))
    const delta: TokenParts = {
      total: Math.max(0, now.total - s.last.total),
      input: Math.max(0, now.input - s.last.input),
      output: Math.max(0, now.output - s.last.output),
      cacheRead: grew(now.cacheRead, s.last.cacheRead),
      cacheWrite: grew(now.cacheWrite, s.last.cacheWrite),
    }
    s.last = now
    if (day) {
      bump(s.rec, day).tokens += delta.total
      addModel(s.rec, s.model ?? "unknown", day, delta)
    }
  }
}

function agyLine(s: FileState, line: string, since: number) {
  if (!line.includes('"USER_INPUT"') && !line.includes('"PLANNER_RESPONSE"')) return
  const step = parseAgyStep(line)
  if (!step || step.at === null || step.at < since) return
  const day = dayKey(step.at)
  if (step.type === "USER_INPUT" && (step.source === null || step.source === "USER_EXPLICIT"))
    bump(s.rec, day).prompts++
  else if (step.type === "PLANNER_RESPONSE") {
    if (step.tokens) {
      const t = step.tokens
      bump(s.rec, day).tokens += t.input + t.output
      addModel(s.rec, step.model ?? "unknown", day, {
        total: t.input + t.output,
        input: t.input,
        output: t.output,
        cacheRead: t.cacheRead,
        cacheWrite: null,
      })
    }
    // A reply that calls no tool ends the turn.
    if (!step.toolCalls) bump(s.rec, day).turns++
  }
}

function agyFiles(dir: string): string[] {
  const base = path.join(dir, "brain")
  if (!existsSync(base)) return []
  const out: string[] = []
  for (const id of readdirSync(base)) {
    const f = antigravityTranscript(dir, id)
    if (f) out.push(f)
  }
  return out
}

function claudeFiles(dir: string): string[] {
  const base = path.join(dir, "projects")
  if (!existsSync(base)) return []
  const out: string[] = []
  for (const d of readdirSync(base)) {
    try {
      for (const f of readdirSync(path.join(base, d))) if (f.endsWith(".jsonl")) out.push(path.join(base, d, f))
    } catch {}
  }
  return out
}

function codexFiles(dir: string, days: number, now: number): string[] {
  const base = path.join(dir, "sessions")
  if (!existsSync(base)) return []
  const out: string[] = []
  // Rollouts are filed by the day they started.
  for (let i = 0; i <= days + 1; i++) {
    const d = new Date(now - i * 86_400_000)
    const folder = path.join(
      base,
      String(d.getFullYear()),
      String(d.getMonth() + 1).padStart(2, "0"),
      String(d.getDate()).padStart(2, "0"),
    )
    if (!existsSync(folder)) continue
    for (const f of readdirSync(folder))
      if (f.startsWith("rollout-") && f.endsWith(".jsonl")) out.push(path.join(folder, f))
  }
  return out
}

// ---------------------------------------------------------------- the report

/** Where a record's work belongs: the arco session it is, else its folder (worktrees beside a repo count as the repo). */
function homeOf(rec: RecordActivity, byNative: Map<string, SessionInfo>): string | null {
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
  // Deepest project first, so a project inside another gets its own work.
  const projectList = [...input.projects].sort((a, b) => b.path.length - a.path.length)
  const projectOf = (home: string | null) => (home ? projectList.find((p) => isInside(p.path, home)) : undefined)
  for (const rec of input.records) {
    // A record read for a longer window may have no work in this one: it adds nothing, not a line at zero.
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

  // Cost and plan limits: the latest the agents reported, per account, over sessions active in the window.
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

/** The history over the last `days` days (a year by default) of the records already read. */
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
