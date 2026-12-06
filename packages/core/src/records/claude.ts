/**
 * Claude Code's records: JSONL transcripts under <config>/projects (sessions, their turns, tokens and cost), and
 * <config>/sessions/<pid>.json, one per running Claude Code process with its own status.
 */
import path from "node:path"
import { existsSync, readdirSync, readFileSync, statSync, type Stats } from "node:fs"
import { sameProcess } from "../platform/pids.ts"
import type { AgentWatcher } from "./watch.ts"
import {
  type WatchRoot,
  type Observed,
  EMPTY_TOKENS,
  type FileCursor,
  readAppended,
  liveStatus,
  textOfUserMessage,
} from "./observed.ts"

export interface ClaudeState extends FileCursor {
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

export function whereFromClaude(entrypoint: string | null): string | null {
  if (!entrypoint) return null
  if (/vscode|cursor|windsurf/i.test(entrypoint)) return "VS Code"
  if (/jetbrains|intellij/i.test(entrypoint)) return "JetBrains"
  if (/desktop|app/i.test(entrypoint)) return "desktop app"
  if (/sdk/i.test(entrypoint)) return "SDK"
  if (/cli/i.test(entrypoint)) return "terminal"
  return entrypoint
}

export function claudeFiles(watcher: AgentWatcher, root: WatchRoot, full: boolean): string[] {
  const base = path.join(root.dir, "projects")
  if (!full) return [...watcher.claude.keys()].filter((f) => f.startsWith(base))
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

export async function scanClaude(
  watcher: AgentWatcher,
  root: WatchRoot,
  full: boolean,
  now: number,
): Promise<Observed[]> {
  const procs = claudeProcs(watcher, root)
  const out: Observed[] = []
  for (const file of claudeFiles(watcher, root, full)) {
    const o = await claudeFile(watcher, root, file, now)
    if (o) out.push(withProcess(watcher, o, procs.get(o.nativeId)))
    await watcher.pace()
  }
  return out
}

/** Claude Code's own account of a process it runs (<config>/sessions/<pid>.json). */
export interface ClaudeProc {
  pid: number
  pidDomain?: string
  procStart?: string
  sessionId: string
  /** busy: a turn is running; idle: at the prompt; waiting: stopped on a question or a permission. */
  status: "busy" | "idle" | "waiting"
  statusAt: number | null
  entrypoint: string | null
  name: string | null
}

const PROC_STATUS = new Set(["busy", "idle", "waiting"])

function readProc(file: string): ClaudeProc | null {
  try {
    const j = JSON.parse(readFileSync(file, "utf8"))
    if (!Number.isInteger(j.pid) || typeof j.sessionId !== "string" || !PROC_STATUS.has(j.status)) return null
    return {
      pid: j.pid,
      pidDomain: typeof j.pidDomain === "string" ? j.pidDomain : undefined,
      procStart: j.procStart === undefined || j.procStart === null ? undefined : String(j.procStart),
      sessionId: j.sessionId,
      status: j.status,
      statusAt: Number.isFinite(j.statusUpdatedAt)
        ? j.statusUpdatedAt
        : Number.isFinite(j.updatedAt)
          ? j.updatedAt
          : null,
      entrypoint: typeof j.entrypoint === "string" ? j.entrypoint : null,
      name: typeof j.name === "string" && j.name.trim() ? j.name.trim() : null,
    }
  } catch {
    return null
  }
}

/**
 * The Claude Code processes running now with a config dir, by conversation: only those still running on this
 * machine as the process their record names (a file left by one that crashed doesn't count).
 */
export function claudeProcs(watcher: AgentWatcher, root: WatchRoot): Map<string, ClaudeProc> {
  const dir = path.join(root.dir, "sessions")
  const out = new Map<string, ClaudeProc>()
  let names: string[]
  try {
    names = readdirSync(dir).filter((n) => /^\d+\.json$/.test(n))
  } catch {
    return out
  }
  const files = new Set(names.map((n) => path.join(dir, n)))
  for (const f of watcher.claudeProcs.keys())
    if (f.startsWith(dir + path.sep) && !files.has(f)) watcher.claudeProcs.delete(f)
  for (const file of files) {
    let mtimeMs: number
    try {
      mtimeMs = statSync(file).mtimeMs
    } catch {
      continue
    }
    let hit = watcher.claudeProcs.get(file)
    if (!hit || hit.mtimeMs !== mtimeMs) {
      hit = { mtimeMs, proc: readProc(file) }
      watcher.claudeProcs.set(file, hit)
    }
    if (hit.proc && sameProcess(hit.proc)) out.set(hit.proc.sessionId, hit.proc)
  }
  return out
}

/**
 * A conversation with Claude Code's own status where its process gives it: exact where the transcript only lets
 * arco guess (a permission prompt mid-turn, a turn still running after minutes of quiet, a closed window).
 */
export function withProcess(watcher: AgentWatcher, o: Observed, proc: ClaudeProc | undefined): Observed {
  if (proc) {
    watcher.claudeRan.add(o.nativeId)
    return {
      ...o,
      status: proc.status === "busy" ? "working" : "waiting",
      statusFrom: "agent",
      statusAt: proc.statusAt ?? undefined,
      asks: proc.status === "waiting",
      running: true,
      title: o.title ?? proc.name,
      where: o.where ?? whereFromClaude(proc.entrypoint),
    }
  }
  // Seen running here, and its process has ended: it was closed.
  if (watcher.claudeRan.has(o.nativeId)) return { ...o, status: "idle", running: false }
  return o
}

export async function claudeFile(
  watcher: AgentWatcher,
  root: WatchRoot,
  file: string,
  now: number,
): Promise<Observed | null> {
  let st: Stats
  try {
    st = statSync(file)
  } catch {
    watcher.claude.delete(file)
    return null
  }
  if (now - st.mtimeMs > watcher.opts.windowMs) {
    watcher.claude.delete(file)
    return null
  }
  let s = watcher.claude.get(file)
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
    watcher.claude.set(file, s)
  }
  if (st.size !== s.size || st.mtimeMs !== s.mtimeMs) {
    await readAppended(file, s, st.size, (line) => claudeLine(s, line), watcher.pace)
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

export function claudeLine(s: ClaudeState, line: string) {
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
