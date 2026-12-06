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
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync, type Stats } from "node:fs"
import type { AccountProvider } from "../types.ts"
import { antigravityConversationCwd } from "../agents/antigravity.ts"
import { recordKey } from "../accounts/accounts.ts"
import { renameRetryingSync } from "../platform/fsretry.ts"
import { readLines } from "./lines.ts"
import {
  type TokenParts,
  type RecordActivity,
  dayKey,
  lastDays,
  type FileState,
  noTokens,
  addModel,
  bump,
} from "./activity-model.ts"
import { claudeLine, codexLine, agyLine, agyFiles, claudeFiles, codexFiles } from "./activity-lines.ts"
export {
  type DayCounts,
  type TokenParts,
  type RecordActivity,
  type ActivityEvent,
  type ActivitySeries,
  type ModelUsage,
  type ActivityReport,
  type ActivityHistory,
  dayKey,
  lastDays,
} from "./activity-model.ts"
export { buildActivity, buildHistory } from "./activity-report.ts"

const yieldNow = () => new Promise<void>((r) => setTimeout(r, 0))
/** How much a scan reads before it lets the dashboard draw. */
const CHUNK = 4 * 1024 * 1024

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
  files = new Map<string, FileState>()
  saved: Map<string, SavedRecord> | null = null
  /** Kept records this process changed or dropped since it last saved. */
  changed = new Set<string>()
  dropped = new Set<string>()
  /** Kept records whose file is known to be gone. */
  gone = new Set<string>()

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
  remember(s: FileState, since: number) {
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
  keptRecords(seen: Set<string>, since: number, now: number): RecordActivity[] {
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
  save() {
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

  async read(s: FileState, size: number, since: number, carried: [number, number][] | null) {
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
