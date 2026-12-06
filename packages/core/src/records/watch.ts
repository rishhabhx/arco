/**
 * watches the session records coding agents already keep on disk, so arco sees every agent on the
 * machine: the ones it started and the ones started elsewhere (another terminal, an editor window,
 * a desktop app), in any repository.
 *
 *   Claude Code  <config>/projects/<dir>/<session>.jsonl   turn boundaries, cwd, branch, entrypoint, tokens
 *                <config>/sessions/<pid>.json             its running processes: busy, idle or waiting on the user
 *   Codex        <home>/sessions/YYYY/MM/DD/rollout-*.jsonl  task start/complete, cwd, originator, tokens, rate limits
 *   OpenCode     <data>/opencode.db (session_v2)             busy/idle times, directory, tokens, cost
 *   Antigravity  <home>/brain/<id>/…/transcript_full.jsonl   turn steps, tokens; the folder from <home>/conversations/<id>.db
 *
 * files are parsed incrementally (only appended bytes are read). every number keeps its provenance.
 */
import type { Database } from "bun:sqlite"
import { type WatchRoot, type Observed, SLICE_MS } from "./observed.ts"
import { type ClaudeProc, type ClaudeState, claudeFile, scanClaude } from "./claude.ts"
import { type AgyState, scanAntigravity } from "./antigravity.ts"
import { type CodexState, codexFile, scanCodex } from "./codex.ts"
import { scanOpencode } from "./opencode.ts"
export {
  type WatchRoot,
  type ObservedStatus,
  type Observed,
  isLimitError,
  isTransientError,
  retryDelayMs,
} from "./observed.ts"

export class AgentWatcher {
  claude = new Map<string, ClaudeState>()
  /** Claude Code's record of each process it runs (sessions/<pid>.json), read again when the file changes. */
  claudeProcs = new Map<string, { mtimeMs: number; proc: ClaudeProc | null }>()
  /** Claude conversations seen running: once their process is gone, they're closed. */
  claudeRan = new Set<string>()
  codex = new Map<string, CodexState>()
  agy = new Map<string, AgyState>()
  dbs = new Map<string, Database>()
  columns = new Map<string, Set<string>>()
  lastFull = 0
  sliceStart = 0

  /** make the next scan list directories again (new files appear only on a full pass). */
  requestFull() {
    this.lastFull = 0
  }

  constructor(readonly opts: { windowMs: number }) {}

  /**
   * re-read whatever changed. a full pass (directory listing) runs at most every `fullEveryMs`. the
   * first pass reads hours of records; it pauses every few milliseconds so the daemon stays responsive.
   * one scan at a time.
   */
  async scan(roots: WatchRoot[], fullEveryMs = 15_000): Promise<Observed[]> {
    const now = Date.now()
    const full = now - this.lastFull >= fullEveryMs
    if (full) this.lastFull = now
    this.sliceStart = performance.now()
    const out: Observed[] = []
    for (const r of roots) {
      try {
        if (r.provider === "claude") out.push(...(await scanClaude(this, r, full, now)))
        else if (r.provider === "codex") out.push(...(await scanCodex(this, r, full, now)))
        else if (r.provider === "antigravity") out.push(...(await scanAntigravity(this, r, full, now)))
        else if (r.provider === "opencode") out.push(...scanOpencode(this, r, now))
      } catch {
        // a store we can't read is skipped, never reported as "no sessions".
      }
    }
    return out
  }

  /** between pieces of a pass: once a slice of time is used, lets the event loop run first. */
  pace = async () => {
    if (performance.now() - this.sliceStart < SLICE_MS) return
    await new Promise<void>((r) => setTimeout(r, 0))
    this.sliceStart = performance.now()
  }

  close() {
    for (const db of this.dbs.values()) db.close()
    this.dbs.clear()
    this.columns.clear()
  }

  /** one Claude or Codex record read whole, as it stands now (other agents' records aren't files). */
  static async readRecord(root: WatchRoot, file: string): Promise<Observed | null> {
    const w = new AgentWatcher({ windowMs: Number.POSITIVE_INFINITY })
    try {
      if (root.provider === "claude") return await claudeFile(w, root, file, Date.now())
      if (root.provider === "codex") return await codexFile(w, root, file, Date.now())
    } catch {}
    return null
  }
}
