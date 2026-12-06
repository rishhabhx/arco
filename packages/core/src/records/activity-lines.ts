/** How each agent's records count as activity: which files hold them, and what a line of each adds. */
import path from "node:path"
import { existsSync, readdirSync } from "node:fs"
import { antigravityTranscript, parseAgyStep } from "../agents/antigravity.ts"
import { type TokenParts, dayKey, textOfUserMessage, type FileState, addModel, bump } from "./activity-model.ts"

export function claudeLine(s: FileState, line: string, since: number, count = true) {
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

export function codexLine(s: FileState, line: string, since: number, count = true) {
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

export function agyLine(s: FileState, line: string, since: number) {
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

export function agyFiles(dir: string): string[] {
  const base = path.join(dir, "brain")
  if (!existsSync(base)) return []
  const out: string[] = []
  for (const id of readdirSync(base)) {
    const f = antigravityTranscript(dir, id)
    if (f) out.push(f)
  }
  return out
}

export function claudeFiles(dir: string): string[] {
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

export function codexFiles(dir: string, days: number, now: number): string[] {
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
