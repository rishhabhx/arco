/**
 * Watches the session records coding agents already keep on disk, so arco sees every agent on the
 * machine: the ones it started and the ones started elsewhere (another terminal, an editor window,
 * a desktop app), in any repository.
 *
 *   Claude Code  <config>/projects/<dir>/<session>.jsonl   turn boundaries, cwd, branch, entrypoint, tokens
 *   Codex        <home>/sessions/YYYY/MM/DD/rollout-*.jsonl  task start/complete, cwd, originator, tokens, rate limits
 *   OpenCode     <data>/opencode.db (session_v2)             busy/idle times, directory, tokens, cost
 *   Antigravity  <home>/brain/<id>/…/transcript_full.jsonl   turn steps, tokens; the folder from <home>/conversations/<id>.db
 *
 * Files are parsed incrementally (only appended bytes are read). Every number keeps its provenance.
 */
import path from "node:path"
import { existsSync, readdirSync, statSync, type Stats } from "node:fs"
import { Database } from "bun:sqlite"
import type { AccountProvider, UsageInfo } from "../types.ts"
import {
  agyUserRequest,
  antigravityConversationCwd,
  antigravityTranscript,
  parseAgyStep,
} from "../agents/antigravity.ts"
import { readLines } from "./lines.ts"

export interface WatchRoot {
  provider: AccountProvider
  accountId: string
  /** Claude: config dir. Codex: CODEX_HOME. OpenCode: its data dir (holding opencode.db). Antigravity: ~/.gemini/antigravity-cli. */
  dir: string
}

export type ObservedStatus = "working" | "waiting" | "idle"

export interface Observed {
  key: string
  agent: AccountProvider
  accountId: string
  nativeId: string
  cwd: string
  title: string | null
  branch: string | null
  /** Where the agent runs, as far as its records say: "VS Code", "terminal", "desktop app", "SDK"… */
  where: string | null
  status: ObservedStatus
  startedAt: number | null
  lastActivityAt: number
  usage: UsageInfo | null
  source: string
  /** When the last turn ended, where the records say so exactly (OpenCode). */
  turnEndedAt?: number | null
  /** That turn ended on an error, as the records give it; `limit` when it was a plan's usage limit. */
  turnError?: { limit: boolean; message: string; type?: string } | null
}

/** An agent's own error for running out of its plan (not a passing rate limit it retries). */
export function isLimitError(type: string, message: string): boolean {
  return (
    /(free|usage|quota|plan)[-_. ]?limit/i.test(type) ||
    /usage limit|free usage|today['’]s free messages|quota (exceeded|reached)|hit your ([\w-]+ )?limit|(weekly|5-hour|daily|monthly) limit/i.test(
      message,
    )
  )
}

/**
 * An error that ended a turn but is likely gone a minute later: a per-minute rate limit, an
 * overloaded or failing server, a response cut off. Not a plan's limit, a sign-in or a bad request.
 */
export function isTransientError(type: string, message: string): boolean {
  if (isLimitError(type, message)) return false
  return (
    /rate[-_ ]?limit|overloaded|server[-_ ]?error|timeout|unavailable/i.test(type) ||
    /\b(429|500|502|503|504|529)\b|too many requests|rate limit|requests per minute|overloaded|temporarily unavailable|stopped arriving|timed out/i.test(
      message,
    )
  )
}

/** How long to wait before trying such a turn again: what the error asks for, else a minute. */
export function retryDelayMs(message: string): number {
  const m =
    /(?:retry|try again)\s+(?:after|in)\s+(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?)?\b/i.exec(
      message,
    )
  let ms = 60_000
  if (m) {
    const n = Number(m[1])
    const unit = (m[2] ?? "s").toLowerCase()
    ms = unit.startsWith("ms") || unit.startsWith("milli") ? n : unit.startsWith("m") ? n * 60_000 : n * 1000
  }
  return Math.min(5 * 60_000, Math.max(10_000, Math.round(ms)))
}

const EMPTY_TOKENS = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 })

/** A working session that has written nothing for this long was most likely closed mid-turn. */
const STALE_WORKING_MS = 10 * 60_000
/** A waiting session untouched for this long is shown as idle (it may have been closed). */
const IDLE_MS = 45 * 60_000

interface FileCursor {
  size: number
  mtimeMs: number
  /** Just past the last whole line read. */
  offset: number
}

interface ClaudeState extends FileCursor {
  nativeId: string | null
  cwd: string | null
  branch: string | null
  entrypoint: string | null
  title: string | null
  turn: "working" | "waiting"
  startedAt: number | null
  model: string | null
  perMessage: Map<string, { input: number; output: number; cacheRead: number; cacheWrite: number }>
  /** Cost per run of Claude Code (a resumed session counts again from zero). */
  costRuns: Map<string, number>
  cost: number | null
}

interface AgyState extends FileCursor {
  nativeId: string
  cwd: string | null
  title: string | null
  turn: "working" | "waiting"
  startedAt: number | null
  model: string | null
  tokens: ReturnType<typeof EMPTY_TOKENS>
  /** Steps that reported tokens. */
  counted: number
}

interface CodexState extends FileCursor {
  nativeId: string | null
  cwd: string | null
  originator: string | null
  source: string | null
  turn: "working" | "waiting"
  startedAt: number | null
  model: string | null
  tokens: ReturnType<typeof EMPTY_TOKENS> | null
  limits: UsageInfo["limits"]
  /** When the limits were reported (the reading's own time). */
  limitsAt: number | null
  plan: string | null
}

/** How long a pass reads before it lets the daemon serve its clients, and how much between checks. */
const SLICE_MS = 20
const SLICE_BYTES = 4 * 1024 * 1024

/** Reads what was appended since the cursor, a line at a time; a rewritten (shorter) file is read again. */
async function readAppended(
  file: string,
  cur: FileCursor,
  size: number,
  onLine: (line: string) => void,
  pace: () => Promise<void>,
) {
  if (size < cur.offset) cur.offset = 0
  for (;;) {
    const r = readLines(file, cur.offset, size, onLine, SLICE_BYTES)
    cur.offset = r.end
    if (!r.more) return
    await pace()
  }
}

function whereFromClaude(entrypoint: string | null): string | null {
  if (!entrypoint) return null
  if (/vscode|cursor|windsurf/i.test(entrypoint)) return "VS Code"
  if (/jetbrains|intellij/i.test(entrypoint)) return "JetBrains"
  if (/desktop|app/i.test(entrypoint)) return "desktop app"
  if (/sdk/i.test(entrypoint)) return "SDK"
  if (/cli/i.test(entrypoint)) return "terminal"
  return entrypoint
}

function whereFromCodex(originator: string | null, source: string | null): string | null {
  const s = `${originator ?? ""} ${source ?? ""}`
  if (/vscode|cursor|windsurf/i.test(s)) return "VS Code"
  if (/desktop|app_server|electron/i.test(s)) return "desktop app"
  if (/exec/i.test(s)) return "codex exec"
  if (/cli|tui/i.test(s)) return "terminal"
  return originator
}

function liveStatus(turn: "working" | "waiting", lastActivityAt: number, now: number): ObservedStatus {
  const age = now - lastActivityAt
  if (turn === "working") return age > STALE_WORKING_MS ? "idle" : "working"
  return age > IDLE_MS ? "idle" : "waiting"
}

function textOfUserMessage(m: any): boolean {
  // A prompt the user typed (string or text blocks), not a tool result fed back to the model.
  const c = m?.content
  if (typeof c === "string") return c.trim().length > 0 && !c.startsWith("<command-") && !c.startsWith("<local-command")
  return Array.isArray(c) && c.some((b: any) => b?.type === "text")
}

export class AgentWatcher {
  private claude = new Map<string, ClaudeState>()
  private codex = new Map<string, CodexState>()
  private agy = new Map<string, AgyState>()
  private dbs = new Map<string, Database>()
  private columns = new Map<string, Set<string>>()
  private lastFull = 0
  private sliceStart = 0

  /** Make the next scan list directories again (new files appear only on a full pass). */
  requestFull() {
    this.lastFull = 0
  }

  constructor(private opts: { windowMs: number }) {}

  /**
   * Re-read whatever changed. A full pass (directory listing) runs at most every `fullEveryMs`. The
   * first pass reads hours of records; it pauses every few milliseconds so the daemon stays responsive.
   * One scan at a time.
   */
  async scan(roots: WatchRoot[], fullEveryMs = 15_000): Promise<Observed[]> {
    const now = Date.now()
    const full = now - this.lastFull >= fullEveryMs
    if (full) this.lastFull = now
    this.sliceStart = performance.now()
    const out: Observed[] = []
    for (const r of roots) {
      try {
        if (r.provider === "claude") out.push(...(await this.scanClaude(r, full, now)))
        else if (r.provider === "codex") out.push(...(await this.scanCodex(r, full, now)))
        else if (r.provider === "antigravity") out.push(...(await this.scanAntigravity(r, full, now)))
        else if (r.provider === "opencode") out.push(...this.scanOpencode(r, now))
      } catch {
        // A store we can't read is skipped, never reported as "no sessions".
      }
    }
    return out
  }

  /** Between pieces of a pass: once a slice of time is used, lets the event loop run first. */
  private pace = async () => {
    if (performance.now() - this.sliceStart < SLICE_MS) return
    await new Promise<void>((r) => setTimeout(r, 0))
    this.sliceStart = performance.now()
  }

  close() {
    for (const db of this.dbs.values()) db.close()
    this.dbs.clear()
    this.columns.clear()
  }

  /** One Claude or Codex record read whole, as it stands now (other agents' records aren't files). */
  static async readRecord(root: WatchRoot, file: string): Promise<Observed | null> {
    const w = new AgentWatcher({ windowMs: Number.POSITIVE_INFINITY })
    try {
      if (root.provider === "claude") return await w.claudeFile(root, file, Date.now())
      if (root.provider === "codex") return await w.codexFile(root, file, Date.now())
    } catch {}
    return null
  }

  // ---------------------------------------------------------------- Claude Code

  private claudeFiles(root: WatchRoot, full: boolean): string[] {
    const base = path.join(root.dir, "projects")
    if (!full) return [...this.claude.keys()].filter((f) => f.startsWith(base))
    if (!existsSync(base)) return []
    const files: string[] = []
    for (const d of readdirSync(base)) {
      const dir = path.join(base, d)
      let entries: string[]
      try {
        entries = readdirSync(dir)
      } catch {
        continue
      }
      for (const f of entries) if (f.endsWith(".jsonl")) files.push(path.join(dir, f))
    }
    return files
  }

  private async scanClaude(root: WatchRoot, full: boolean, now: number): Promise<Observed[]> {
    const out: Observed[] = []
    for (const file of this.claudeFiles(root, full)) {
      const o = await this.claudeFile(root, file, now)
      if (o) out.push(o)
      await this.pace()
    }
    return out
  }

  private async claudeFile(root: WatchRoot, file: string, now: number): Promise<Observed | null> {
    let st: Stats
    try {
      st = statSync(file)
    } catch {
      this.claude.delete(file)
      return null
    }
    if (now - st.mtimeMs > this.opts.windowMs) {
      this.claude.delete(file)
      return null
    }
    let s = this.claude.get(file)
    if (!s) {
      s = {
        size: 0,
        mtimeMs: 0,
        offset: 0,
        nativeId: null,
        cwd: null,
        branch: null,
        entrypoint: null,
        title: null,
        turn: "waiting",
        startedAt: null,
        model: null,
        perMessage: new Map(),
        costRuns: new Map(),
        cost: null,
      }
      this.claude.set(file, s)
    }
    if (st.size !== s.size || st.mtimeMs !== s.mtimeMs) {
      await readAppended(file, s, st.size, (line) => this.claudeLine(s, line), this.pace)
      s.size = st.size
      s.mtimeMs = st.mtimeMs
    }
    // A transcript with no turn at all is a session opened and closed without use.
    if (!s.nativeId || !s.cwd || (s.perMessage.size === 0 && !s.title)) return null
    const t = EMPTY_TOKENS()
    for (const u of s.perMessage.values()) {
      t.input += u.input
      t.output += u.output
      t.cacheRead += u.cacheRead
      t.cacheWrite += u.cacheWrite
    }
    return {
      key: `claude:${s.nativeId}`,
      agent: "claude",
      accountId: root.accountId,
      nativeId: s.nativeId,
      cwd: s.cwd,
      title: s.title,
      branch: s.branch,
      where: whereFromClaude(s.entrypoint),
      status: liveStatus(s.turn, st.mtimeMs, now),
      startedAt: s.startedAt,
      lastActivityAt: st.mtimeMs,
      usage: {
        model: s.model,
        tokens: s.perMessage.size ? t : null,
        tokensSource: s.perMessage.size ? "counted" : "unknown",
        costUSD: s.cost,
        costSource: s.cost === null ? "unknown" : "estimated",
        costNote: s.cost === null ? null : "Claude Code's API-price estimate",
        limits: null,
        limitsSource: "unknown",
        plan: null,
        updatedAt: st.mtimeMs,
      },
      source: file,
    }
  }

  private claudeLine(s: ClaudeState, line: string) {
    if (!line.trim()) return
    // Tool results are most of a transcript's bytes and change nothing here: the turn is already
    // working (since the prompt), and every line carries the session's id and folder.
    if (line.includes('"tool_use_id"') && !line.includes('"type":"assistant"')) return
    let j: any
    try {
      j = JSON.parse(line)
    } catch {
      return
    }
    if (j.sessionId && !s.nativeId) s.nativeId = j.sessionId
    if (j.cwd) s.cwd = j.cwd
    if (j.gitBranch) s.branch = j.gitBranch
    if (j.entrypoint) s.entrypoint = j.entrypoint
    const ts = j.timestamp ? Date.parse(j.timestamp) : NaN
    if (!s.startedAt && Number.isFinite(ts)) s.startedAt = ts
    switch (j.type) {
      case "ai-title":
        if (j.aiTitle) s.title = String(j.aiTitle)
        return
      case "summary":
        if (j.summary && !s.title) s.title = String(j.summary)
        return
      case "cost-state": {
        // One record per run of Claude Code, kept up to date during the run. A run that recorded no
        // model usage says nothing about cost (its zero isn't a price).
        const used = j.modelUsage && typeof j.modelUsage === "object" && Object.keys(j.modelUsage).length > 0
        if (typeof j.totalCostUSD === "number" && (used || j.totalCostUSD > 0)) {
          s.costRuns.set(String(j.startTime ?? "run"), j.totalCostUSD)
          s.cost = [...s.costRuns.values()].reduce((a, b) => a + b, 0)
        }
        return
      }
      case "user":
        if (!j.isSidechain && !j.isMeta) s.turn = "working"
        if (!s.title && !j.isSidechain && textOfUserMessage(j.message)) {
          const c = j.message.content
          const text = typeof c === "string" ? c : (c.find((b: any) => b?.type === "text")?.text ?? "")
          s.title = String(text).split("\n")[0]!.slice(0, 80) || null
        }
        return
      case "assistant": {
        const m = j.message ?? {}
        if (m.model && m.model !== "<synthetic>") s.model = m.model
        const u = m.usage
        if (u && m.id) {
          s.perMessage.set(m.id, {
            input: u.input_tokens ?? 0,
            output: u.output_tokens ?? 0,
            cacheRead: u.cache_read_input_tokens ?? 0,
            cacheWrite: u.cache_creation_input_tokens ?? 0,
          })
        }
        if (!j.isSidechain && m.stop_reason) s.turn = m.stop_reason === "tool_use" ? "working" : "waiting"
        return
      }
      case "system":
        if (j.subtype === "turn_duration" && !j.isSidechain) s.turn = "waiting"
        return
    }
  }

  // ---------------------------------------------------------------- Antigravity

  private agyFiles(root: WatchRoot, full: boolean): string[] {
    const base = path.join(root.dir, "brain")
    if (!full) return [...this.agy.keys()].filter((f) => f.startsWith(base))
    if (!existsSync(base)) return []
    const files: string[] = []
    for (const id of readdirSync(base)) {
      const f = antigravityTranscript(root.dir, id)
      if (f) files.push(f)
    }
    return files
  }

  private async scanAntigravity(root: WatchRoot, full: boolean, now: number): Promise<Observed[]> {
    const out: Observed[] = []
    for (const file of this.agyFiles(root, full)) {
      await this.pace()
      let st: Stats
      try {
        st = statSync(file)
      } catch {
        this.agy.delete(file)
        continue
      }
      if (now - st.mtimeMs > this.opts.windowMs) {
        this.agy.delete(file)
        continue
      }
      let s = this.agy.get(file)
      if (!s) {
        // <home>/brain/<conversation>/.system_generated/logs/<transcript>
        const nativeId = path.basename(path.dirname(path.dirname(path.dirname(file))))
        s = {
          size: 0,
          mtimeMs: 0,
          offset: 0,
          nativeId,
          cwd: null,
          title: null,
          turn: "waiting",
          startedAt: null,
          model: null,
          tokens: EMPTY_TOKENS(),
          counted: 0,
        }
        this.agy.set(file, s)
      }
      if (st.size !== s.size || st.mtimeMs !== s.mtimeMs) {
        await readAppended(file, s, st.size, (line) => this.agyLine(s, line), this.pace)
        s.size = st.size
        s.mtimeMs = st.mtimeMs
        if (!s.cwd) s.cwd = antigravityConversationCwd(root.dir, s.nativeId)
      }
      // A conversation nobody typed into, or one whose folder isn't recorded, has nothing to show.
      if (!s.cwd || !s.title) continue
      out.push({
        key: `antigravity:${s.nativeId}`,
        agent: "antigravity",
        accountId: root.accountId,
        nativeId: s.nativeId,
        cwd: s.cwd,
        title: s.title,
        branch: null,
        where: "terminal",
        status: liveStatus(s.turn, st.mtimeMs, now),
        startedAt: s.startedAt,
        lastActivityAt: st.mtimeMs,
        usage: {
          model: s.model,
          tokens: s.counted ? { ...s.tokens } : null,
          tokensSource: s.counted ? "reported" : "unknown",
          costUSD: null,
          costSource: "unknown",
          costNote: null,
          limits: null,
          limitsSource: "unknown",
          plan: null,
          updatedAt: st.mtimeMs,
        },
        source: file,
      })
    }
    return out
  }

  private agyLine(s: AgyState, line: string) {
    const step = parseAgyStep(line)
    if (!step) return
    if (step.at !== null && !s.startedAt) s.startedAt = step.at
    if (step.type === "USER_INPUT") {
      s.turn = "working"
      if (!s.title) s.title = agyUserRequest(step.content)?.split("\n")[0]?.slice(0, 80) ?? null
    } else if (step.type === "PLANNER_RESPONSE") {
      if (step.model) s.model = step.model
      if (step.tokens) {
        s.tokens.input += step.tokens.input
        s.tokens.output += step.tokens.output
        s.tokens.cacheRead += step.tokens.cacheRead
        s.counted++
      }
      // A reply that calls no tool ends the turn.
      s.turn = step.toolCalls ? "working" : "waiting"
    }
  }

  // ---------------------------------------------------------------- Codex

  private codexFiles(root: WatchRoot, full: boolean, now: number): string[] {
    const base = path.join(root.dir, "sessions")
    if (!full) return [...this.codex.keys()].filter((f) => f.startsWith(base))
    if (!existsSync(base)) return []
    const files: string[] = []
    // Rollouts are filed by start date; a long session keeps writing to its start day's folder.
    const days = Math.ceil(this.opts.windowMs / 86_400_000) + 1
    for (let i = 0; i <= days; i++) {
      const d = new Date(now - i * 86_400_000)
      const dir = path.join(
        base,
        String(d.getFullYear()),
        String(d.getMonth() + 1).padStart(2, "0"),
        String(d.getDate()).padStart(2, "0"),
      )
      if (!existsSync(dir)) continue
      for (const f of readdirSync(dir))
        if (f.startsWith("rollout-") && f.endsWith(".jsonl")) files.push(path.join(dir, f))
    }
    return files
  }

  private async scanCodex(root: WatchRoot, full: boolean, now: number): Promise<Observed[]> {
    const out: Observed[] = []
    for (const file of this.codexFiles(root, full, now)) {
      const o = await this.codexFile(root, file, now)
      if (o) out.push(o)
      await this.pace()
    }
    return out
  }

  private async codexFile(root: WatchRoot, file: string, now: number): Promise<Observed | null> {
    let st: Stats
    try {
      st = statSync(file)
    } catch {
      this.codex.delete(file)
      return null
    }
    if (now - st.mtimeMs > this.opts.windowMs) {
      this.codex.delete(file)
      return null
    }
    let s = this.codex.get(file)
    if (!s) {
      s = {
        size: 0,
        mtimeMs: 0,
        offset: 0,
        nativeId: null,
        cwd: null,
        originator: null,
        source: null,
        turn: "waiting",
        startedAt: null,
        model: null,
        tokens: null,
        limits: null,
        limitsAt: null,
        plan: null,
      }
      this.codex.set(file, s)
    }
    if (st.size !== s.size || st.mtimeMs !== s.mtimeMs) {
      await readAppended(file, s, st.size, (line) => this.codexLine(s, line), this.pace)
      s.size = st.size
      s.mtimeMs = st.mtimeMs
    }
    if (!s.nativeId || !s.cwd) return null
    return {
      key: `codex:${s.nativeId}`,
      agent: "codex",
      accountId: root.accountId,
      nativeId: s.nativeId,
      cwd: s.cwd,
      title: null,
      branch: null,
      where: whereFromCodex(s.originator, s.source),
      status: liveStatus(s.turn, st.mtimeMs, now),
      startedAt: s.startedAt,
      lastActivityAt: st.mtimeMs,
      usage: {
        model: s.model,
        tokens: s.tokens,
        tokensSource: s.tokens ? "reported" : "unknown",
        costUSD: null,
        costSource: "unknown",
        costNote: null,
        limits: s.limits,
        limitsSource: s.limits ? "reported" : "unknown",
        limitsAt: s.limits ? (s.limitsAt ?? st.mtimeMs) : null,
        plan: s.plan,
        updatedAt: st.mtimeMs,
      },
      source: file,
    }
  }

  private codexLine(s: CodexState, line: string) {
    if (!line.trim()) return
    let j: any
    try {
      j = JSON.parse(line)
    } catch {
      return
    }
    const p = j.payload ?? {}
    if (j.type === "session_meta") {
      s.nativeId = p.id ?? p.session_id ?? s.nativeId
      s.cwd = p.cwd ?? s.cwd
      s.originator = p.originator ?? null
      s.source = typeof p.source === "string" ? p.source : p.source ? JSON.stringify(p.source) : null
      const ts = Date.parse(p.timestamp ?? j.timestamp ?? "")
      if (Number.isFinite(ts)) s.startedAt = ts
      return
    }
    if (j.type === "turn_context") {
      if (p.model) s.model = p.model
      if (p.cwd) s.cwd = p.cwd
      return
    }
    if (j.type !== "event_msg") return
    switch (p.type) {
      case "task_started":
      case "user_message":
        s.turn = "working"
        return
      case "task_complete":
      case "turn_aborted":
        s.turn = "waiting"
        return
      case "token_count": {
        const t = p.info?.total_token_usage
        if (t) {
          s.tokens = {
            input: t.input_tokens ?? 0,
            output: t.output_tokens ?? 0,
            cacheRead: t.cached_input_tokens ?? 0,
            cacheWrite: t.cache_write_input_tokens ?? 0,
            reasoning: t.reasoning_output_tokens ?? 0,
          }
        }
        const rl = p.rate_limits
        if (rl) {
          const limits: NonNullable<UsageInfo["limits"]> = []
          for (const k of ["primary", "secondary"] as const) {
            const w = rl[k]
            if (w && typeof w.used_percent === "number") {
              limits.push({
                name: windowName(w.window_minutes) ?? k,
                usedPercent: w.used_percent,
                windowMinutes: w.window_minutes ?? null,
                resetsAt: typeof w.resets_at === "number" ? w.resets_at * 1000 : null,
              })
            }
          }
          if (limits.length) {
            s.limits = limits
            const at = Date.parse(j.timestamp ?? "")
            s.limitsAt = Number.isFinite(at) ? at : null
          }
          if (rl.plan_type) s.plan = String(rl.plan_type)
        }
        return
      }
    }
  }

  // ---------------------------------------------------------------- OpenCode

  private db(file: string): Database | null {
    let db = this.dbs.get(file)
    if (db) return db
    if (!existsSync(file)) return null
    db = new Database(file, { readonly: true })
    this.dbs.set(file, db)
    return db
  }

  /** Whether OpenCode's session table has a column (older versions lack some). */
  private hasColumn(db: Database, file: string, column: string): boolean {
    let cols = this.columns.get(file)
    if (!cols) {
      cols = new Set((db.query("pragma table_info(session_v2)").all() as { name: string }[]).map((c) => c.name))
      // No table yet (a database being created): ask again next time.
      if (cols.size) this.columns.set(file, cols)
    }
    return cols.has(column)
  }

  /** Why an OpenCode session's last turn failed, from its last idle record. */
  private opencodeError(db: Database, id: string): { limit: boolean; message: string; type: string } | null {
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

  private scanOpencode(root: WatchRoot, now: number): Observed[] {
    const file = path.join(root.dir, "opencode.db")
    const db = this.db(file)
    if (!db) return []
    let rows: any[]
    try {
      const outcome = this.hasColumn(db, file, "idle_outcome") ? "idle_outcome" : "null as idle_outcome"
      rows = db
        .query(
          `select id, directory, title, model, cost, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read,
                  tokens_cache_write, time_created, time_updated, time_busy, time_idle, ${outcome}
           from session_v2 where parent_id is null and time_archived is null and time_updated > ?`,
        )
        .all(now - this.opts.windowMs) as any[]
    } catch {
      this.dbs.get(file)?.close()
      this.dbs.delete(file)
      this.columns.delete(file)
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
            ? (this.opencodeError(db, String(r.id)) ?? { limit: false, message: "failed" })
            : null,
      } satisfies Observed
    })
  }
}

function windowName(minutes: unknown): string | null {
  if (typeof minutes !== "number") return null
  if (minutes === 300) return "5h"
  if (minutes === 10080) return "weekly"
  if (minutes % 1440 === 0) return `${minutes / 1440}d`
  if (minutes % 60 === 0) return `${minutes / 60}h`
  return `${minutes}m`
}

function opencodeModel(v: unknown): string | null {
  if (typeof v !== "string" || !v) return null
  if (!v.startsWith("{")) return v
  try {
    const m = JSON.parse(v)
    return m.providerID && m.id ? `${m.providerID}/${m.id}` : (m.id ?? null)
  } catch {
    return v
  }
}
