/** The per-account queue: how many agents run at once on an account, and starting the next one. */
import type { Daemon } from "../daemon.ts"
import { type Runtime, type Launch, ACTIVE } from "./shared.ts"
import { loadUserConfig } from "../platform/config.ts"
import { warmWorktree } from "../git/warm.ts"
import { runSetup, spawnAgent } from "./processes.ts"

export function limitFor(rt: Runtime): number {
  const { accountId, kind, agent } = rt.info
  if (!accountId || kind === "login" || agent === "shell") return 0
  const q = loadUserConfig().queue
  return Math.max(0, Number(q.accounts?.[accountId] ?? q.perAccount ?? 0) || 0)
}

/** Agents at work on this account, not counting `except` (the one deciding whether to start). */
export function activeOn(d: Daemon, accountId: string | null, except: Runtime): number {
  let n = 0
  for (const rt of d.runtimes.values())
    if (rt !== except && rt.info.accountId === accountId && ACTIVE.includes(rt.info.status)) n++
  return n
}

/** Start the agent now, or queue it while its account already has its limit of agents at work. */
export function launch(d: Daemon, rt: Runtime, how: Launch) {
  const limit = limitFor(rt)
  if (limit > 0 && activeOn(d, rt.info.accountId, rt) >= limit) {
    rt.pendingLaunch = how
    if (rt.info.status !== "queued") {
      rt.mirror.write(
        `\x1b[2m[arco] queued: ${rt.info.accountId} already has ${limit} agent${limit > 1 ? "s" : ""} at work\x1b[0m\r\n`,
      )
      d.patch(rt, { status: "queued", meta: { ...rt.info.meta, queuedAt: Date.now() } }, "queued")
    }
    return
  }
  rt.pendingLaunch = null
  if (how.warm?.length && rt.info.repoPath) {
    if (rt.info.status === "queued") d.patch(rt, { status: "starting" })
    rt.phase = "setup"
    rt.mirror.write(`[2m[arco] warming ${how.warm.join(", ")} from the main checkout…[0m
`)
    void warmWorktree(rt.info.repoPath, rt.info.worktreePath, how.warm)
      .catch((e) => [
        {
          entry: how.warm!.join(","),
          status: "failed" as const,
          method: null,
          ms: 0,
          note: String((e as Error)?.message ?? e),
        },
      ])
      .then((results) => {
        for (const r of results) {
          const what =
            r.status === "copied" ? `copied in ${(r.ms / 1000).toFixed(1)}s, ${r.method}` : `${r.status}: ${r.note}`
          rt.mirror.write(`[2m[arco] ${r.entry}: ${what}[0m
`)
        }
        d.setMeta(rt, { warmed: results })
        if (rt.stopRequested || !d.runtimes.has(rt.info.id)) return
        launch(d, rt, { ...how, warm: [] })
      })
    return
  }
  if (how.setup) {
    if (rt.info.status === "queued") d.patch(rt, { status: "starting" })
    runSetup(d, rt, how.setup)
  } else spawnAgent(d, rt, how.resume)
}

export function scheduleDrain(d: Daemon) {
  if (d.drainTimer || d.stopping) return
  d.drainTimer = setTimeout(() => drainQueue(d), 50)
}

export function drainQueue(d: Daemon) {
  d.drainTimer = null
  const queued = [...d.runtimes.values()]
    .filter((r) => r.info.status === "queued" && r.pendingLaunch)
    .sort((a, b) => Number(a.info.meta.queuedAt ?? a.info.createdAt) - Number(b.info.meta.queuedAt ?? b.info.createdAt))
  for (const rt of queued) launch(d, rt, rt.pendingLaunch!)
}
