/** sessions after a restart: restored from the store, and the ones that were mid-turn continued. */
import path from "node:path"
import { existsSync } from "node:fs"
import type { Daemon } from "../daemon.ts"
import {
  type Runtime,
  type Continuation,
  CONTINUE_PROMPT,
  CONTINUE_LIMIT,
  CONTINUE_WINDOW_MS,
  log,
  readTail,
} from "./shared.ts"
import { paths } from "../platform/paths.ts"
import { Mirror } from "../terminal/pty.ts"
import { adapterFor } from "../agents/adapters.ts"
import { loadRepoConfig, loadUserConfig, sessionPref } from "../platform/config.ts"
import { LIVE_STATUSES } from "../types.ts"
import { launch, scheduleDrain } from "./queue.ts"
import { inject } from "./review.ts"

/**
 * sessions from a previous daemon: their processes are gone, so they're detached, with their
 * last screen. one that was running is marked to continue (continueSessions).
 */
export function restoreSessions(d: Daemon) {
  for (const info of d.store.listSessions()) {
    const mirror = new Mirror(info.cols, info.rows)
    const logFile = path.join(paths.sessionDir(info.id), "output.log")
    const tail = readTail(logFile, 256 * 1024)
    if (tail) mirror.replay(tail)
    if (info.meta.transport === "chat" && (LIVE_STATUSES.includes(info.status) || info.status === "detached")) {
      // a chat has no process to lose: it waits for its next message, and goes on from its log and its agent's record.
      info.status = "waiting"
      info.pid = null
      info.attention = null
      const { continuation: _, ...meta } = info.meta
      info.meta = meta
      d.store.updateSession(info.id, { status: "waiting", pid: null, attention: null, meta })
    } else if (LIVE_STATUSES.includes(info.status)) {
      // still live in the records: that daemon ended without stopping its sessions.
      const continuation: Continuation = {
        from: info.status,
        attention: info.attention,
        inSetup: info.meta.phase === "setup",
        at: Date.now(),
        cause: "lost",
      }
      info.status = "detached"
      info.pid = null
      info.attention = null
      info.meta = { ...info.meta, continuation }
      d.store.updateSession(info.id, { status: "detached", pid: null, attention: null, meta: info.meta })
      d.store.addEvent(info.id, "detached", { reason: "daemon ended without stopping it" })
    }
    // what happens to one marked to continue is said once that's decided.
    const note =
      info.status !== "detached"
        ? `session ${info.status}`
        : info.meta.continuation
          ? "process ended when arco restarted"
          : "process ended when arco restarted; resume to continue"
    mirror.write(`\r\n\x1b[0m\x1b[2m[arco] ${note}\x1b[0m\r\n`)
    const rt = d.newRuntime(info, mirror)
    if (info.status === "queued") {
      const cfg = loadRepoConfig(info.repoPath)
      rt.pendingLaunch = {
        resume: false,
        setup: info.meta.ownsWorktree ? cfg.worktree.setup : null,
        warm: info.meta.ownsWorktree ? cfg.worktree.warm : [],
      }
    }
    d.runtimes.set(info.id, rt)
  }
  scheduleDrain(d)
}

/**
 * sessions the last daemon was running when it ended (an update, a restart, a crash, a reboot)
 * start again where they were: each agent resumes its conversation, and one whose turn was cut
 * short is asked to go on. one that had asked something comes back waiting, its question gone.
 * they stay detached when continuing after a restart is off for them (their own choice, else
 * [sessions] continueAfterRestart), and so does one whose daemon keeps ending unexpectedly.
 */
export function continueSessions(d: Daemon) {
  const cfg = loadUserConfig()
  const now = Date.now()
  for (const rt of d.runtimes.values()) {
    const c = rt.info.meta.continuation as Continuation | null | undefined
    if (!c) continue
    const info = rt.info
    const prev = info.meta.recoveries as { count: number; at: number } | null | undefined
    // unexpected ends in a row: a clean stop, or a few quiet minutes, start the count again.
    const recoveries = c.cause === "lost" ? (prev && now - prev.at < CONTINUE_WINDOW_MS ? prev.count : 0) + 1 : 0
    d.patch(rt, {
      meta: { ...info.meta, continuation: null, recoveries: recoveries ? { count: recoveries, at: now } : null },
    })
    // a sign-in starts again from arco account login.
    if (info.kind === "login") continue
    const adapter = adapterFor(info.agent)
    // stopped during its setup command: the agent never started, so it starts as it would have.
    const fresh = c.inSetup && !info.agentSessionId
    const own = typeof (info.meta.prefs as Record<string, unknown> | undefined)?.continueAfterRestart === "boolean"
    const why = info.meta.script
      ? "a script runs once"
      : !sessionPref(info.meta, "continueAfterRestart", cfg)
        ? `continuing after a restart is turned off${own ? " for it" : ""}`
        : info.done
          ? "it was marked done"
          : !existsSync(info.worktreePath)
            ? `${info.worktreePath} no longer exists`
            : !fresh && !adapter.canResume(info)
              ? `arco never learned ${adapter.label}'s conversation id`
              : recoveries > CONTINUE_LIMIT
                ? `arco ended unexpectedly ${CONTINUE_LIMIT} times in a row while it ran`
                : null
    if (why) {
      rt.mirror.write(`\x1b[2m[arco] not continued: ${why}; resume to continue\x1b[0m\r\n`)
      d.setMeta(rt, { notContinued: why })
      d.store.addEvent(info.id, "not_continued", { reason: why, from: c.from, cause: c.cause })
      continue
    }
    const turn = c.from === "working" && !c.attention && info.agent !== "shell" && !fresh
    const asked = c.attention === "permission" || c.attention === "input"
    const note = fresh
      ? "starting it again"
      : info.agent === "shell"
        ? "a new shell in the same folder"
        : turn
          ? "resuming its conversation; its turn was cut short, so arco will ask it to go on"
          : asked
            ? "resuming its conversation; it had asked you something, and the question is gone: tell it how to go on"
            : "resuming its conversation"
    rt.mirror.write(`\x1b[2m[arco] ${note}\x1b[0m\r\n`)
    d.store.addEvent(info.id, "continued", { from: c.from, cause: c.cause, turn })
    if (fresh) {
      const cfg = loadRepoConfig(info.repoPath)
      const own = Boolean(info.meta.ownsWorktree)
      launch(d, rt, {
        resume: false,
        setup: own ? cfg.worktree.setup : null,
        warm: own && !info.meta.warmed ? cfg.worktree.warm : [],
      })
    } else launch(d, rt, { resume: info.agent !== "shell", setup: null, warm: [] })
    if (turn) void continueTurn(d, rt)
  }
}

/** asks an agent whose turn a restart cut short to go on, once it's back at its prompt. */
export async function continueTurn(d: Daemon, rt: Runtime) {
  if (!(await untilReady(d, rt))) return
  try {
    await inject(d, rt, CONTINUE_PROMPT, true)
    d.setMeta(rt, { askedAt: Date.now() })
    d.store.addEvent(rt.info.id, "turn_continued", {})
  } catch (e) {
    // a dialog is up (a sign-in, a trust prompt): that's for a person.
    log(`session ${rt.info.id}: not asked to go on: ${(e as Error).message}`)
  }
}

/**
 * until an agent arco just started is at its prompt: it has drawn its screen, then gone quiet (or,
 * for one whose screen keeps redrawing, had a while to load). one queued for its account's slot
 * waits for that first. false when it ends or is stopped, or isn't ready within `ms` of starting.
 */
export async function untilReady(d: Daemon, rt: Runtime, ms = 60_000): Promise<boolean> {
  let end = Date.now() + ms
  for (;;) {
    if (d.stopping || rt.stopRequested || d.runtimes.get(rt.info.id) !== rt) return false
    const now = Date.now()
    const up = now - rt.spawnedAt
    if (rt.info.status === "queued" && !rt.pty) end = now + ms
    else if (!rt.pty || rt.pty.exited) return false
    else if (
      rt.phase === "agent" &&
      rt.info.status !== "starting" &&
      ((up > 3000 && now - (rt.info.lastActivityAt ?? 0) > 1500) || up > 12_000)
    )
      return true
    if (now > end) return false
    await Bun.sleep(250)
  }
}
