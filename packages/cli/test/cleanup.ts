import { rmSync } from "node:fs"

/**
 * Remove a test's temp folder once nothing has it open. On Windows a folder can't be removed while
 * a process that is still exiting (the daemon, a session's shell or console) has a file or its
 * working directory there.
 */
export async function removeWhenFree(dir: string, ms = 15000) {
  const end = Date.now() + ms
  for (;;) {
    try {
      rmSync(dir, { recursive: true, force: true })
      return
    } catch (e) {
      if (Date.now() > end) throw e
      await Bun.sleep(200)
    }
  }
}
