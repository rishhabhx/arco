/**
 * the per-account queue: how many agents run at once on an account, and starting the next one, its new worktrees
 * made ready first.
 */
import type { Daemon } from "../daemon.ts"
import { type Runtime, type Launch, type SetupStep, type WarmStep, ACTIVE } from "./shared.ts"
import { loadRepoConfig, loadUserConfig } from "../platform/config.ts"
import { repoParts } from "../coordination/workspace.ts"
import type { SessionInfo } from "../types.ts"
import { warmWorktree } from "../git/warm.ts"
import { runSetup, spawnAgent } from "./processes.ts"

export function limitFor(rt: Runtime): number {
  const { accountId, kind, agent } = rt.info
  if (!accountId || kind === "login" || agent === "shell") return 0
  const q = loadUserConfig().queue
  return Math.max(0, Number(q.accounts?.[accountId] ?? q.perAccount ?? 0) || 0)
}

/** agents at work on this account, not counting `except` (the one deciding whether to start). */
export function activeOn(d: Daemon, accountId: string | null, except: Runtime): number {
  let n = 0
  for (const rt of d.runtimes.values())
    if (rt !== except && rt.info.accountId === accountId && ACTIVE.includes(rt.info.status)) n++
  return n
}

/** start the agent now, or queue it while its account already has its limit of agents at work. */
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
  const [warm, ...warmRest] = how.warm ?? []
  if (warm) {
    if (rt.info.status === "queued") d.patch(rt, { status: "starting" })
    rt.phase = "setup"
    rt.mirror.write(`\x1b[2m[arco] warming ${warm.entries.join(", ")} from the main checkout…\x1b[0m\r\n`)
    void warmWorktree(warm.repoPath, warm.worktreePath, warm.entries)
      .catch((e) => [
        {
          entry: warm.entries.join(","),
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
          rt.mirror.write(`\x1b[2m[arco] ${r.entry}: ${what}\x1b[0m\r\n`)
        }
        d.setMeta(rt, { warmed: [...((rt.info.meta.warmed as unknown[] | undefined) ?? []), ...results] })
        if (rt.stopRequested || !d.runtimes.has(rt.info.id)) return
        launch(d, rt, { ...how, warm: warmRest })
      })
    return
  }
  if (how.setup.length) {
    if (rt.info.status === "queued") d.patch(rt, { status: "starting" })
    runSetup(d, rt, how.setup)
  } else spawnAgent(d, rt, how.resume)
}

/**
 * what makes a session's own new worktrees ready, from each repository's arco.toml: the ignored directories it warms
 * them with (unless that's done) and its setup command.
 */
export function preparation(
  info: SessionInfo,
  opts: { warm?: boolean } = {},
): { setup: SetupStep[]; warm: WarmStep[] } {
  const setup: SetupStep[] = []
  const warm: WarmStep[] = []
  if (!info.meta.ownsWorktree) return { setup, warm }
  for (const part of repoParts(info)) {
    const cfg = loadRepoConfig(part.repoPath).worktree
    if (opts.warm !== false && cfg.warm?.length)
      warm.push({ repoPath: part.repoPath, worktreePath: part.worktreePath, entries: cfg.warm })
    if (cfg.setup) setup.push({ cwd: part.worktreePath, command: cfg.setup })
  }
  return { setup, warm }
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
