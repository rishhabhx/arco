/** Antigravity's records (agy's step transcripts under <home>/brain): conversations, their turns and tokens. */
import path from "node:path"
import { existsSync, readdirSync, statSync, type Stats } from "node:fs"
import {
  agyUserRequest,
  antigravityConversationCwd,
  antigravityTranscript,
  parseAgyStep,
} from "../agents/antigravity.ts"
import type { AgentWatcher } from "./watch.ts"
import { type WatchRoot, type Observed, EMPTY_TOKENS, type FileCursor, readAppended, liveStatus } from "./observed.ts"

export interface AgyState extends FileCursor {
  nativeId: string
  cwd: string | null
  title: string | null
  turn: "working" | "waiting"
  startedAt: number | null
  model: string | null
  tokens: ReturnType<typeof EMPTY_TOKENS>
  /** steps that reported tokens. */
  counted: number
}

export function agyFiles(watcher: AgentWatcher, root: WatchRoot, full: boolean): string[] {
  const base = path.join(root.dir, "brain")
  if (!full) return [...watcher.agy.keys()].filter((f) => f.startsWith(base))
  if (!existsSync(base)) return []
  const files: string[] = []
  for (const id of readdirSync(base)) {
    const f = antigravityTranscript(root.dir, id)
    if (f) files.push(f)
  }
  return files
}

export async function scanAntigravity(
  watcher: AgentWatcher,
  root: WatchRoot,
  full: boolean,
  now: number,
): Promise<Observed[]> {
  const out: Observed[] = []
  for (const file of agyFiles(watcher, root, full)) {
    await watcher.pace()
    let st: Stats
    try {
      st = statSync(file)
    } catch {
      watcher.agy.delete(file)
      continue
    }
    if (now - st.mtimeMs > watcher.opts.windowMs) {
      watcher.agy.delete(file)
      continue
    }
    let s = watcher.agy.get(file)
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
      watcher.agy.set(file, s)
    }
    if (st.size !== s.size || st.mtimeMs !== s.mtimeMs) {
      await readAppended(file, s, st.size, (line) => agyLine(s, line), watcher.pace)
      s.size = st.size
      s.mtimeMs = st.mtimeMs
      if (!s.cwd) s.cwd = antigravityConversationCwd(root.dir, s.nativeId)
    }
    // a conversation nobody typed into, or one whose folder isn't recorded, has nothing to show.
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

export function agyLine(s: AgyState, line: string) {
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
    // a reply that calls no tool ends the turn.
    s.turn = step.toolCalls ? "working" : "waiting"
  }
}
