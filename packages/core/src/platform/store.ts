import { Database } from "bun:sqlite"
import { ensureDir, paths } from "./paths.ts"
import path from "node:path"
import { existsSync, readdirSync, rmSync, statSync } from "node:fs"
import { ArcoError } from "../protocol.ts"
import type { AccountInfo, AccountProvider, Gateway, ProjectInfo, SessionInfo } from "../types.ts"

export const MIGRATIONS: string[] = [
  `
  CREATE TABLE accounts (
    id TEXT PRIMARY KEY,
    provider TEXT NOT NULL,
    label TEXT NOT NULL,
    profile_dir TEXT,
    is_default INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    UNIQUE(provider, label)
  );
  CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    kind TEXT NOT NULL,
    agent TEXT NOT NULL,
    account_id TEXT,
    repo_path TEXT,
    worktree_path TEXT NOT NULL,
    branch TEXT,
    base_ref TEXT,
    status TEXT NOT NULL,
    attention TEXT,
    done INTEGER NOT NULL DEFAULT 0,
    agent_session_id TEXT,
    pid INTEGER,
    exit_code INTEGER,
    prompt TEXT,
    parent_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    last_activity_at INTEGER,
    cols INTEGER NOT NULL DEFAULT 120,
    rows INTEGER NOT NULL DEFAULT 32,
    meta TEXT NOT NULL DEFAULT '{}'
  );
  CREATE INDEX sessions_repo ON sessions(repo_path);
  CREATE TABLE events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    ts INTEGER NOT NULL,
    type TEXT NOT NULL,
    data TEXT NOT NULL DEFAULT '{}'
  );
  CREATE INDEX events_session ON events(session_id, id);
  `,
  `
  CREATE TABLE projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    path TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    opened_at INTEGER
  );
  `,
  `
  ALTER TABLE accounts ADD COLUMN gateway TEXT;
  `,
]

type SessionRow = {
  id: string
  title: string
  kind: string
  agent: string
  account_id: string | null
  repo_path: string | null
  worktree_path: string
  branch: string | null
  base_ref: string | null
  status: string
  attention: string | null
  done: number
  agent_session_id: string | null
  pid: number | null
  exit_code: number | null
  prompt: string | null
  parent_id: string | null
  created_at: number
  updated_at: number
  last_activity_at: number | null
  cols: number
  rows: number
  meta: string
}

const SESSION_COLUMNS: Record<keyof Omit<SessionInfo, "attached">, string> = {
  id: "id",
  title: "title",
  kind: "kind",
  agent: "agent",
  accountId: "account_id",
  repoPath: "repo_path",
  worktreePath: "worktree_path",
  branch: "branch",
  baseRef: "base_ref",
  status: "status",
  attention: "attention",
  done: "done",
  agentSessionId: "agent_session_id",
  pid: "pid",
  exitCode: "exit_code",
  prompt: "prompt",
  parentId: "parent_id",
  createdAt: "created_at",
  updatedAt: "updated_at",
  lastActivityAt: "last_activity_at",
  cols: "cols",
  rows: "rows",
  meta: "meta",
}

function rowToSession(r: SessionRow): SessionInfo {
  return {
    id: r.id,
    title: r.title,
    kind: r.kind as SessionInfo["kind"],
    agent: r.agent as SessionInfo["agent"],
    accountId: r.account_id,
    repoPath: r.repo_path,
    worktreePath: r.worktree_path,
    branch: r.branch,
    baseRef: r.base_ref,
    status: r.status as SessionInfo["status"],
    attention: r.attention as SessionInfo["attention"],
    done: r.done === 1,
    agentSessionId: r.agent_session_id,
    pid: r.pid,
    exitCode: r.exit_code,
    prompt: r.prompt,
    parentId: r.parent_id,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    lastActivityAt: r.last_activity_at,
    attached: 0,
    cols: r.cols,
    rows: r.rows,
    meta: JSON.parse(r.meta || "{}"),
  }
}

function toColumnValue(key: string, value: unknown): unknown {
  if (key === "meta") return JSON.stringify(value ?? {})
  if (key === "done") return value ? 1 : 0
  return value ?? null
}

export class Store {
  readonly db: Database

  constructor(private file = paths.db) {
    ensureDir(path.dirname(file))
    this.db = new Database(file, { create: true })
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 3000; PRAGMA foreign_keys = ON;")
    this.migrate()
  }

  private migrate() {
    const { user_version } = this.db.query("PRAGMA user_version").get() as { user_version: number }
    if (user_version > MIGRATIONS.length) {
      this.db.close()
      throw new ArcoError(
        "database_newer",
        `${this.file} was last used by a newer arco (database version ${user_version}; this arco knows ${MIGRATIONS.length}). Update arco, or go back to a copy saved before that arco changed it (${path.join(path.dirname(this.file), "backups")}).`,
        "arco update",
      )
    }
    if (user_version > 0 && user_version < MIGRATIONS.length) this.backup(user_version)
    for (let v = user_version; v < MIGRATIONS.length; v++) {
      this.db.transaction(() => {
        this.db.exec(MIGRATIONS[v]!)
        this.db.exec(`PRAGMA user_version = ${v + 1}`)
      })()
    }
  }

  /**
   * A copy of the database before this arco migrates it: going back to an older arco needs the
   * database as that one left it (there are no down migrations). The newest three are kept.
   */
  private backup(from: number) {
    const dir = ensureDir(path.join(path.dirname(this.file), "backups"))
    const stem = `${path.basename(this.file, ".db")}-v${from}-${new Date().toISOString().replace(/[:.]/g, "-")}`
    let name = `${stem}.db`
    for (let n = 2; existsSync(path.join(dir, name)); n++) name = `${stem}-${n}.db`
    this.db.query("VACUUM INTO ?").run(path.join(dir, name))
    const prefix = `${path.basename(this.file, ".db")}-v`
    const copies = readdirSync(dir)
      .filter((f) => f.startsWith(prefix) && f.endsWith(".db"))
      .map((f) => ({ f, at: statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => a.at - b.at || a.f.localeCompare(b.f))
    for (const old of copies.slice(0, -3)) rmSync(path.join(dir, old.f), { force: true })
  }

  // ---- sessions

  insertSession(s: SessionInfo) {
    const keys = Object.keys(SESSION_COLUMNS) as (keyof typeof SESSION_COLUMNS)[]
    const cols = keys.map((k) => SESSION_COLUMNS[k])
    const sql = `INSERT INTO sessions (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`
    this.db.query(sql).run(...(keys.map((k) => toColumnValue(k, s[k])) as any[]))
  }

  updateSession(id: string, patch: Partial<SessionInfo>) {
    const entries = Object.entries(patch).filter(([k]) => k in SESSION_COLUMNS && k !== "id")
    if (entries.length === 0) return
    const sets = entries.map(([k]) => `${SESSION_COLUMNS[k as keyof typeof SESSION_COLUMNS]} = ?`)
    const values = entries.map(([k, v]) => toColumnValue(k, v))
    this.db.query(`UPDATE sessions SET ${sets.join(", ")} WHERE id = ?`).run(...(values as any[]), id)
  }

  getSession(id: string): SessionInfo | null {
    const row = this.db.query("SELECT * FROM sessions WHERE id = ?").get(id) as SessionRow | null
    return row ? rowToSession(row) : null
  }

  listSessions(): SessionInfo[] {
    const rows = this.db.query("SELECT * FROM sessions ORDER BY created_at DESC").all() as SessionRow[]
    return rows.map(rowToSession)
  }

  deleteSession(id: string) {
    this.db.query("DELETE FROM events WHERE session_id = ?").run(id)
    this.db.query("DELETE FROM sessions WHERE id = ?").run(id)
  }

  // ---- events (an append-only log per session: status changes, hook payloads, reviews)

  addEvent(sessionId: string, type: string, data: unknown = {}) {
    this.db
      .query("INSERT INTO events (session_id, ts, type, data) VALUES (?, ?, ?, ?)")
      .run(sessionId, Date.now(), type, JSON.stringify(data))
  }

  listEvents(sessionId: string, limit = 200): { id: number; ts: number; type: string; data: unknown }[] {
    const rows = this.db
      .query("SELECT id, ts, type, data FROM events WHERE session_id = ? ORDER BY id DESC LIMIT ?")
      .all(sessionId, limit) as { id: number; ts: number; type: string; data: string }[]
    return rows.reverse().map((r) => ({ ...r, data: JSON.parse(r.data) }))
  }

  /** Events of these types since a time, oldest first (activity graphs). */
  listEventsSince(since: number, types: string[]): { sessionId: string; ts: number; type: string; data: any }[] {
    if (!types.length) return []
    const rows = this.db
      .query(
        `SELECT session_id, ts, type, data FROM events WHERE ts >= ? AND type IN (${types.map(() => "?").join(",")}) ORDER BY ts`,
      )
      .all(since, ...types) as { session_id: string; ts: number; type: string; data: string }[]
    return rows.map((r) => ({ sessionId: r.session_id, ts: r.ts, type: r.type, data: JSON.parse(r.data) }))
  }

  // ---- accounts

  listAccounts(): AccountInfo[] {
    const rows = this.db.query("SELECT * FROM accounts ORDER BY provider, created_at").all() as any[]
    return rows.map((r) => ({
      id: r.id,
      provider: r.provider as AccountProvider,
      label: r.label,
      profileDir: r.profile_dir,
      createdAt: r.created_at,
      isDefault: r.is_default === 1,
      gateway: (r.gateway ?? null) as Gateway | null,
    }))
  }

  getAccount(id: string): AccountInfo | null {
    return this.listAccounts().find((a) => a.id === id) ?? null
  }

  insertAccount(a: AccountInfo) {
    this.db
      .query(
        "INSERT INTO accounts (id, provider, label, profile_dir, is_default, created_at, gateway) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(a.id, a.provider, a.label, a.profileDir, a.isDefault ? 1 : 0, a.createdAt, a.gateway ?? null)
  }

  setDefaultAccount(provider: AccountProvider, id: string) {
    this.db.transaction(() => {
      this.db.query("UPDATE accounts SET is_default = 0 WHERE provider = ?").run(provider)
      this.db.query("UPDATE accounts SET is_default = 1 WHERE id = ?").run(id)
    })()
  }

  deleteAccount(id: string) {
    this.db.query("DELETE FROM accounts WHERE id = ?").run(id)
  }

  // ---- projects

  listProjects(): ProjectInfo[] {
    const rows = this.db.query("SELECT * FROM projects ORDER BY created_at").all() as any[]
    return rows.map((r) => ({ id: r.id, name: r.name, path: r.path, createdAt: r.created_at, openedAt: r.opened_at }))
  }

  insertProject(p: ProjectInfo) {
    this.db
      .query("INSERT INTO projects (id, name, path, created_at, opened_at) VALUES (?, ?, ?, ?, ?)")
      .run(p.id, p.name, p.path, p.createdAt, p.openedAt)
  }

  updateProject(id: string, patch: { name?: string; openedAt?: number }) {
    if (patch.name !== undefined) this.db.query("UPDATE projects SET name = ? WHERE id = ?").run(patch.name, id)
    if (patch.openedAt !== undefined)
      this.db.query("UPDATE projects SET opened_at = ? WHERE id = ?").run(patch.openedAt, id)
  }

  deleteProject(id: string) {
    this.db.query("DELETE FROM projects WHERE id = ?").run(id)
  }
}
