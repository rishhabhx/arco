/** OpenCode's records (its SQLite database): sessions, whether busy, tokens, cost and turn errors. */
import path from "node:path"
import { existsSync } from "node:fs"
import { Database } from "bun:sqlite"
import type { AgentWatcher } from "./watch.ts"
import { type WatchRoot, type Observed, isLimitError, liveStatus } from "./observed.ts"

export function windowName(minutes: unknown): string | null {
  if (typeof minutes !== "number") return null
  if (minutes === 300) return "5h"
  if (minutes === 10080) return "weekly"
  if (minutes % 1440 === 0) return `${minutes / 1440}d`
  if (minutes % 60 === 0) return `${minutes / 60}h`
  return `${minutes}m`
}

export function opencodeModel(v: unknown): string | null {
  if (typeof v !== "string" || !v) return null
  if (!v.startsWith("{")) return v
  try {
    const m = JSON.parse(v)
    return m.providerID && m.id ? `${m.providerID}/${m.id}` : (m.id ?? null)
  } catch {
    return v
  }
}

export function openDb(watcher: AgentWatcher, file: string): Database | null {
  let db = watcher.dbs.get(file)
  if (db) return db
  if (!existsSync(file)) return null
  db = new Database(file, { readonly: true })
  watcher.dbs.set(file, db)
  return db
}

/** Whether OpenCode's session table has a column (older versions lack some). */
export function hasColumn(watcher: AgentWatcher, db: Database, file: string, column: string): boolean {
  let cols = watcher.columns.get(file)
  if (!cols) {
    cols = new Set((db.query("pragma table_info(session_v2)").all() as { name: string }[]).map((c) => c.name))
    // No table yet (a database being created): ask again next time.
    if (cols.size) watcher.columns.set(file, cols)
  }
  return cols.has(column)
}

/** Why an OpenCode session's last turn failed, from its last idle record. */
export function opencodeError(db: Database, id: string): { limit: boolean; message: string; type: string } | null {
  try {
    const row = db
      .query("select data from session_message where session_id = ? and type = 'idle' order by seq desc limit 1")
      .get(id) as { data: string } | null
    const e = row ? JSON.parse(row.data)?.error : null
    if (!e) return null
    const type = String(e.type ?? "")
    const message = String(e.message ?? e.type ?? "failed")
    return { limit: isLimitError(type, message), message, type }
  } catch {
    return null
  }
}

export function scanOpencode(watcher: AgentWatcher, root: WatchRoot, now: number): Observed[] {
  const file = path.join(root.dir, "opencode.db")
  const db = openDb(watcher, file)
  if (!db) return []
  let rows: any[]
  try {
    const outcome = hasColumn(watcher, db, file, "idle_outcome") ? "idle_outcome" : "null as idle_outcome"
    rows = db
      .query(
        `select id, directory, title, model, cost, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read,
                tokens_cache_write, time_created, time_updated, time_busy, time_idle, ${outcome}
         from session_v2 where parent_id is null and time_archived is null and time_updated > ?`,
      )
      .all(now - watcher.opts.windowMs) as any[]
  } catch {
    watcher.dbs.get(file)?.close()
    watcher.dbs.delete(file)
    watcher.columns.delete(file)
    return []
  }
  return rows.map((r) => {
    const busy = Number(r.time_busy ?? 0)
    const idle = Number(r.time_idle ?? 0)
    const last = Math.max(Number(r.time_updated ?? 0), busy, idle)
    const tokens = {
      input: r.tokens_input ?? 0,
      output: r.tokens_output ?? 0,
      cacheRead: r.tokens_cache_read ?? 0,
      cacheWrite: r.tokens_cache_write ?? 0,
      reasoning: r.tokens_reasoning ?? 0,
    }
    const hasTokens = tokens.input + tokens.output > 0
    // A turn ended: it went busy, then idle (a new session is idle before its first turn).
    const ended = busy > 0 && idle >= busy ? idle : null
    return {
      key: `opencode:${r.id}`,
      agent: "opencode" as const,
      accountId: root.accountId,
      nativeId: String(r.id),
      cwd: String(r.directory),
      title: r.title ?? null,
      branch: null,
      where: null,
      status: liveStatus(busy > idle ? "working" : "waiting", last, now),
      startedAt: r.time_created ?? null,
      lastActivityAt: last,
      usage: {
        model: opencodeModel(r.model),
        tokens: hasTokens ? tokens : null,
        tokensSource: hasTokens ? "reported" : "unknown",
        costUSD: typeof r.cost === "number" ? r.cost : null,
        costSource: typeof r.cost === "number" ? "estimated" : "unknown",
        costNote: "OpenCode's price-table estimate",
        limits: null,
        limitsSource: "unknown",
        plan: null,
        updatedAt: last,
      },
      source: file,
      turnEndedAt: ended,
      turnError:
        ended && r.idle_outcome === "failed"
          ? (opencodeError(db, String(r.id)) ?? { limit: false, message: "failed" })
          : null,
    } satisfies Observed
  })
}
