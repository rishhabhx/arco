/** Keeping the computer awake while agents work, if the user asked for it. */
import type { Daemon } from "../daemon.ts"
import { ACTIVE, AWAKE_GRACE_MS, log } from "./shared.ts"
import { holdAwake } from "../platform/awake.ts"

/** Holds the computer awake while any agent is at work, and lets go a while after the last one stops. */
export function updateAwake(d: Daemon) {
  if (d.stopping) return
  const a = d.awake
  const want =
    d.config().power.keepAwake !== false &&
    [...d.runtimes.values()].some((r) => ACTIVE.includes(r.info.status) && r.pty && !r.pty.exited)
  if (want) {
    if (a.release) clearTimeout(a.release)
    a.release = null
    // One that failed waits a while before it's tried again.
    if (a.hold || Date.now() - a.failedAt < 10 * 60_000) return
    a.hold = holdAwake({
      has: (b) => Boolean(Bun.which(b)),
      onError: (m) => {
        a.error = m
        a.hold = null
        a.failedAt = Date.now()
        log(`keep awake: ${m}`)
      },
    })
    if (a.hold) {
      a.error = null
      log(`keeping the computer awake while agents work (${a.hold.how})`)
    }
  } else if (a.hold && !a.release) {
    a.release = setTimeout(() => {
      a.release = null
      a.hold?.release()
      a.hold = null
      log("no agent at work: the computer may sleep again")
    }, AWAKE_GRACE_MS)
  }
}
