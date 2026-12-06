/**
 * renames and removals that ride out Windows' brief locks. while another program has a file or a
 * folder open for a moment (an editor's git status reading a new folder, an antivirus scan of
 * files just written, the search indexer), Windows refuses to rename or remove it: the call fails
 * with EPERM, EACCES or EBUSY and works a moment later. elsewhere these are plain calls.
 */
import { renameSync, rmSync } from "node:fs"

const BUSY = new Set(["EPERM", "EACCES", "EBUSY", "ENOTEMPTY"])

/** whether `e` is Windows refusing because something has the path open. */
export function isBusy(e: unknown): boolean {
  return process.platform === "win32" && BUSY.has((e as NodeJS.ErrnoException)?.code ?? "")
}

async function retrying(fn: () => void, budgetMs: number) {
  const start = Date.now()
  for (let wait = 10; ; wait = Math.min(wait * 2, 250)) {
    try {
      return fn()
    } catch (e) {
      if (!isBusy(e) || Date.now() - start + wait > budgetMs) throw e
      await Bun.sleep(wait)
    }
  }
}

function retryingSync(fn: () => void, budgetMs: number) {
  const start = Date.now()
  for (let wait = 10; ; wait = Math.min(wait * 2, 250)) {
    try {
      return fn()
    } catch (e) {
      if (!isBusy(e) || Date.now() - start + wait > budgetMs) throw e
      Bun.sleepSync(wait)
    }
  }
}

export function renameRetrying(from: string, to: string, budgetMs = 5000): Promise<void> {
  return retrying(() => renameSync(from, to), budgetMs)
}

/** removes a file or folder (nothing there is fine). */
export function removeRetrying(p: string, budgetMs = 5000): Promise<void> {
  return retrying(() => rmSync(p, { recursive: true, force: true }), budgetMs)
}

/** for callers that can't wait asynchronously; the wait is short, as it holds up the caller. */
export function renameRetryingSync(from: string, to: string, budgetMs = 1000): void {
  retryingSync(() => renameSync(from, to), budgetMs)
}
