/**
 * conversations arco no longer lists: a session's after it was removed, the one a session left for another (Claude
 * Code's /clear, a chat moved to another agent), and an agent arco didn't start that was taken off the list. their
 * records stay where the agent keeps them, so the watcher would find them again and list them as agents arco didn't
 * start; it leaves these out until they go on (someone resumes one in a terminal or an editor).
 */
import { readFileSync, renameSync, writeFileSync } from "node:fs"
import { ensureDir, paths } from "../platform/paths.ts"
import path from "node:path"
import { log } from "./shared.ts"

/** older ones are past any watch window worth keeping. */
const KEEP_MS = 30 * 86_400_000
/** what an agent writes as it stops (it was just removed) is still the conversation as arco left it. */
const SETTLE_MS = 30_000

export class Forgotten {
  private ids: Map<string, number> | null = null

  /** by the agent's own conversation id: unique on its own (uuids, thread ids). */
  private load(): Map<string, number> {
    if (this.ids) return this.ids
    this.ids = new Map()
    try {
      const saved = JSON.parse(readFileSync(paths.forgotten, "utf8")) as Record<string, unknown>
      for (const [id, at] of Object.entries(saved)) if (typeof at === "number") this.ids.set(id, at)
    } catch {}
    return this.ids
  }

  forget(id: string | null | undefined, at = Date.now()) {
    if (!id) return
    const ids = this.load()
    ids.set(id, Math.max(at, ids.get(id) ?? 0))
    const old = Date.now() - KEEP_MS
    for (const [k, t] of ids) if (t < old) ids.delete(k)
    try {
      ensureDir(path.dirname(paths.forgotten))
      const tmp = `${paths.forgotten}.tmp`
      writeFileSync(tmp, JSON.stringify(Object.fromEntries(ids)))
      renameSync(tmp, paths.forgotten)
    } catch (e) {
      log(`forgotten: ${(e as Error).message}`)
    }
  }

  /** the conversation was forgotten, and nothing was written to it since. */
  has(id: string, lastActivityAt: number): boolean {
    const at = this.load().get(id)
    return at !== undefined && lastActivityAt <= at + SETTLE_MS
  }
}
