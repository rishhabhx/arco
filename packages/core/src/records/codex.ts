/** Codex's records (rollout JSONL under <home>/sessions by start date): sessions, turns, tokens and plan limits. */
import path from "node:path"
import { existsSync, readdirSync, statSync, type Stats } from "node:fs"
import type { UsageInfo } from "../types.ts"
import type { AgentWatcher } from "./watch.ts"
import {
  type WatchRoot,
  type Observed,
  type EMPTY_TOKENS,
  type FileCursor,
  readAppended,
  liveStatus,
} from "./observed.ts"
import { windowName } from "./opencode.ts"

export interface CodexState extends FileCursor {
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

export function whereFromCodex(originator: string | null, source: string | null): string | null {
  const s = `${originator ?? ""} ${source ?? ""}`
  if (/vscode|cursor|windsurf/i.test(s)) return "VS Code"
  if (/desktop|app_server|electron/i.test(s)) return "desktop app"
  if (/exec/i.test(s)) return "codex exec"
  if (/cli|tui/i.test(s)) return "terminal"
  return originator
}

export function codexFiles(watcher: AgentWatcher, root: WatchRoot, full: boolean, now: number): string[] {
  const base = path.join(root.dir, "sessions")
  if (!full) return [...watcher.codex.keys()].filter((f) => f.startsWith(base))
  if (!existsSync(base)) return []
  const files: string[] = []
  // Rollouts are filed by start date; a long session keeps writing to its start day's folder.
  const days = Math.ceil(watcher.opts.windowMs / 86_400_000) + 1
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

export async function scanCodex(
  watcher: AgentWatcher,
  root: WatchRoot,
  full: boolean,
  now: number,
): Promise<Observed[]> {
  const out: Observed[] = []
  for (const file of codexFiles(watcher, root, full, now)) {
    const o = await codexFile(watcher, root, file, now)
    if (o) out.push(o)
    await watcher.pace()
  }
  return out
}

export async function codexFile(
  watcher: AgentWatcher,
  root: WatchRoot,
  file: string,
  now: number,
): Promise<Observed | null> {
  let st: Stats
  try {
    st = statSync(file)
  } catch {
    watcher.codex.delete(file)
    return null
  }
  if (now - st.mtimeMs > watcher.opts.windowMs) {
    watcher.codex.delete(file)
    return null
  }
  let s = watcher.codex.get(file)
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
    watcher.codex.set(file, s)
  }
  if (st.size !== s.size || st.mtimeMs !== s.mtimeMs) {
    await readAppended(file, s, st.size, (line) => codexLine(s, line), watcher.pace)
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

export function codexLine(s: CodexState, line: string) {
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
