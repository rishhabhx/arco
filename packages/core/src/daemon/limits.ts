/** usage limits: a session that hits one waits, and continues by itself once the limit resets. */
import { existsSync } from "node:fs"
import type { Daemon } from "../daemon.ts"
import {
  type Runtime,
  LIMIT_RESUME_PROMPT,
  LIMIT_RESUME_GRACE_MS,
  LIMIT_RESUME_RETRY_MS,
  LIMIT_RESUME_OVERDUE_MS,
  log,
} from "./shared.ts"
import { ArcoError } from "../protocol.ts"
import { adapterFor } from "../agents/adapters.ts"
import { sessionPref } from "../platform/config.ts"
import { resetFromLimits, resetFromText, type LimitReset } from "../accounts/limits.ts"
import type { UsageInfo } from "../types.ts"
import { launch } from "./queue.ts"
import { inject } from "./review.ts"
import { untilReady } from "./restore.ts"
import { autoContinueLater, willAutoContinue } from "./continue.ts"

/**
 * the agent hit its plan's usage limit: when that resets, from its records or what it said. with
 * resuming at the reset on for it (its own choice, else [sessions] resumeAtLimitReset), or when
 * asked (arco resume --at-reset), arco asks it to go on then. a reset nothing names stays
 * unknown, and nothing is scheduled.
 */
export function onLimit(d: Daemon, rt: Runtime, texts: (string | null | undefined)[]) {
  const now = Date.now()
  const usage = rt.info.meta.usage as UsageInfo | null | undefined
  let reset = resetFromLimits(usage?.limits, now)
  for (const t of texts) if (!reset && t) reset = resetFromText(t, now)
  const resumed = rt.info.meta.limitResumedAt
  // limited again right after arco resumed it: the reset it read was wrong, or the plan is still
  // out. that's for a person now.
  const again = typeof resumed === "number" && now - resumed < LIMIT_RESUME_RETRY_MS
  const wanted = sessionPref(rt.info.meta, "resumeAtLimitReset") || Boolean(rt.info.meta.resumeAtReset)
  const armed = Boolean(reset) && wanted && !again
  // the account is out too: nothing else is started on it, or moved to it, before the reset.
  if (rt.info.accountId) d.limitedAccounts.set(rt.info.accountId, { hitAt: now, resetAt: reset?.at ?? null })
  // going on elsewhere by itself (continue.ts): it waits for the reset only if no account can take it.
  const moves = !moving(rt) && willAutoContinue(rt.info)
  d.setMeta(rt, { limitReset: reset, resumeAtReset: moves ? false : armed, limitHitAt: now, autoContinuing: moves })
  d.store.addEvent(rt.info.id, "limit", {
    resetAt: reset?.at ?? null,
    source: reset?.source ?? null,
    armed: moves ? false : armed,
    again,
    autoContinue: moves,
  })
  scheduleLimitResume(d)
  if (moves) autoContinueLater(d, rt, armed)
}

/** already on its way elsewhere: another report of the same limit changes nothing (a flag a restart left is stale). */
const moving = (rt: Runtime) =>
  rt.info.meta.autoContinuing === true && Date.now() - Number(rt.info.meta.limitHitAt ?? 0) < 120_000

/** sets the timer for the next session due to be asked to go on once its limit has reset. */
export function scheduleLimitResume(d: Daemon) {
  if (d.limitTimer) clearTimeout(d.limitTimer)
  d.limitTimer = null
  if (d.stopping) return
  let next = Infinity
  for (const rt of d.runtimes.values()) {
    const r = rt.info.meta.limitReset as LimitReset | null | undefined
    if (rt.info.meta.resumeAtReset && r) next = Math.min(next, r.at + LIMIT_RESUME_GRACE_MS)
  }
  if (next === Infinity) return
  // at least hourly: a timer runs late after the machine sleeps, and can't wait past ~24 days.
  d.limitTimer = setTimeout(() => resumeLimited(d), Math.max(1000, Math.min(next - Date.now(), 3_600_000)))
}

/** each session whose limit has reset since it was scheduled is asked to go on, once. */
export function resumeLimited(d: Daemon) {
  d.limitTimer = null
  const now = Date.now()
  for (const rt of [...d.runtimes.values()]) {
    const r = rt.info.meta.limitReset as LimitReset | null | undefined
    if (!rt.info.meta.resumeAtReset || !r || r.at + LIMIT_RESUME_GRACE_MS > now) continue
    d.setMeta(rt, { resumeAtReset: false })
    const why =
      rt.info.meta.blocker !== "usage limit"
        ? "it is no longer limited"
        : rt.info.status === "stopped" || rt.stopRequested
          ? "it was stopped"
          : rt.info.done
            ? "it was marked done"
            : now - r.at > LIMIT_RESUME_OVERDUE_MS
              ? "the reset was more than a day ago"
              : null
    if (why) d.store.addEvent(rt.info.id, "limit_resume_skipped", { reason: why })
    else
      void resumeAfterLimit(d, rt).catch((e) =>
        log(`session ${rt.info.id}: resuming after its limit failed: ${(e as Error).message}`),
      )
  }
  scheduleLimitResume(d)
}

/** asks an agent to go on now that its limit has reset, resuming its conversation first if it isn't running. */
export async function resumeAfterLimit(d: Daemon, rt: Runtime) {
  d.setMeta(rt, { resumeAtReset: false, limitResumedAt: Date.now() })
  d.store.addEvent(rt.info.id, "limit_resumed", {})
  if (!rt.pty || rt.pty.exited) {
    const adapter = adapterFor(rt.info.agent)
    if (!existsSync(rt.info.worktreePath) || !adapter.canResume(rt.info)) {
      throw new ArcoError(
        "not_resumable",
        `${rt.info.id} can't be resumed: ${existsSync(rt.info.worktreePath) ? `arco never learned ${adapter.label}'s conversation id` : `${rt.info.worktreePath} no longer exists`}.`,
      )
    }
    rt.mirror.write(`\x1b[2m[arco] its usage limit has reset: resuming its conversation\x1b[0m\r\n`)
    launch(d, rt, { resume: true, setup: null, warm: [] })
    if (!(await untilReady(d, rt))) return
  }
  await inject(d, rt, LIMIT_RESUME_PROMPT, true)
  d.setMeta(rt, { askedAt: Date.now() })
}
