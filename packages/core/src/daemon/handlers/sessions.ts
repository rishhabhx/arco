/** the daemon's requests about sessions: starting, listing, typing into, changing, handing off and putting them away. */
import path from "node:path"
import { existsSync } from "node:fs"
import type { Daemon } from "../../daemon.ts"
import { type Channel, type Handler, enc, log, queueOf } from "../shared.ts"
import { ArcoError, encodeData } from "../../protocol.ts"
import { answersQueries } from "../../terminal/pty.ts"
import { adapterFor } from "../../agents/adapters.ts"
import { SESSION_PREFS, sessionPref, type SessionPref } from "../../platform/config.ts"
import type { ActivityEvent } from "../../records/activity.ts"
import type { LimitReset } from "../../accounts/limits.ts"
import type { CreateSessionParams, SessionInfo } from "../../types.ts"
import { resumeAfterLimit, scheduleLimitResume } from "../limits.ts"
import { sendNotices } from "../notices.ts"
import { cleanPlan, removeSession } from "../cleanup.ts"
import { deliverQueue } from "../prs.ts"
import { createSession, spawnAgent } from "../processes.ts"
import { launch } from "../queue.ts"
import { inject, startReview } from "../review.ts"
import { handoff, moveSession, switchSession } from "../handoff.ts"
import { scanReposOf } from "../conflicts.ts"
import { externalSession, forgetExternal } from "../watching.ts"
import { repoParts } from "../../coordination/workspace.ts"
import * as G from "../../git/git.ts"

export function sessionsHandlers(d: Daemon) {
  return {
    "session.list": (_c, p: { external?: boolean }) =>
      d.allSessions().filter((s) => p.external !== false || s.kind !== "external"),
    "session.get": (_c, p: { id: string }) => d.infoOf(p.id),
    "session.adopt": async (_c, p: { id: string; force?: boolean; cols?: number; rows?: number }) => {
      const ext = d.external.get(p.id) ?? [...d.external.values()].find((s) => s.id.startsWith(p.id))
      if (!ext) throw new ArcoError("not_found", `No external session ${p.id}.`, "arco ls")
      const quietFor = Date.now() - (ext.lastActivityAt ?? 0)
      if (!p.force && ext.status !== "idle" && quietFor < 5 * 60_000) {
        const where = ext.meta.where ? ` in ${ext.meta.where}` : ""
        throw new ArcoError(
          "still_active",
          `${ext.id} was active ${Math.round(quietFor / 1000)}s ago${where}. Close it there first: two copies of one conversation can overwrite each other's work.`,
          `arco adopt ${ext.id} --force`,
        )
      }
      return createSession(d, {
        agent: ext.agent,
        cwd: (ext.meta.cwd as string) ?? ext.worktreePath,
        worktree: false,
        title: ext.title,
        accountId: ext.accountId,
        resumeAgentSessionId: ext.agentSessionId ?? undefined,
        cols: p.cols,
        rows: p.rows,
      })
    },
    "session.create": (_c, p: CreateSessionParams) => createSession(d, p),
    "session.attach": async (
      conn,
      p: { id: string; cols: number; rows: number; interactive?: boolean; claim?: boolean },
    ) => {
      const rt = d.rt(p.id)
      const ch: Channel = {
        id: d.nextChannel++,
        conn,
        rt,
        interactive: p.interactive !== false,
        cols: p.cols ?? rt.info.cols,
        rows: p.rows ?? rt.info.rows,
        claimedAt: 0,
        pending: [],
      }
      conn.channels.set(ch.id, ch)
      rt.channels.add(ch)
      rt.replyGate.add(ch.id)
      if (ch.interactive && (p.claim !== false || !d.owner(rt))) ch.claimedAt = Date.now()
      d.applySize(rt)
      const snap = await rt.mirror.snapshot()
      return {
        result: {
          channel: ch.id,
          session: d.view(rt),
          answersQueries: rt.pty ? rt.pty.answersQueries : answersQueries(),
        },
        __after: () => {
          if (conn.socket.destroyed) return
          conn.socket.write(encodeData(ch.id, enc.encode("\x1b[0m\x1b[H\x1b[2J" + snap)))
          for (const chunk of ch.pending ?? []) conn.socket.write(encodeData(ch.id, chunk))
          ch.pending = null
          d.emit("session.updated", d.view(rt))
        },
      }
    },
    "session.detach": (conn, p: { channel: number }) => {
      const ch = conn.channels.get(p.channel)
      if (ch) d.dropChannel(ch)
      return { ok: true }
    },
    "session.resize": (conn, p: { channel: number; cols: number; rows: number; claim?: boolean }) => {
      const ch = conn.channels.get(p.channel)
      if (!ch) return { ok: false }
      ch.cols = p.cols
      ch.rows = p.rows
      if (p.claim) ch.claimedAt = Date.now()
      if (d.owner(ch.rt) === ch) d.applySize(ch.rt)
      return { ok: true, cols: ch.rt.info.cols, rows: ch.rt.info.rows }
    },
    "session.claim": (conn, p: { channel: number; cols?: number; rows?: number }) => {
      const ch = conn.channels.get(p.channel)
      if (ch) {
        if (p.cols) ch.cols = p.cols
        if (p.rows) ch.rows = p.rows
        ch.claimedAt = Date.now()
        d.applySize(ch.rt)
      }
      return { ok: true }
    },
    "session.send": async (_c, p: { id: string; text?: string; submit?: boolean; raw?: string }) => {
      const rt = d.rt(p.id)
      // raw: exact keystrokes (answering a menu), instead of pasted text followed by Enter.
      if (typeof p.raw === "string") {
        if (!rt.pty || rt.pty.exited)
          throw new ArcoError("not_running", `Session ${rt.info.id} is not running.`, `arco resume ${rt.info.id}`)
        rt.pty.write(p.raw)
        d.keysWhilePrompt(rt)
      } else await inject(d, rt, String(p.text ?? ""), p.submit !== false)
      return { ok: true }
    },
    "session.stop": (_c, p: { id: string; force?: boolean }) => {
      const rt = d.rt(p.id)
      rt.stopRequested = true
      rt.pty?.kill(Boolean(p.force))
      rt.chat?.stop()
      // a queued session keeps how it would have started, for resume.
      if (!rt.pty) d.patch(rt, { status: "stopped" })
      return { ok: true }
    },
    "session.resume": async (_c, p: { id: string }) => {
      const rt = d.rt(p.id)
      // running, held by its usage limit: the user says it has reset, so it goes on now.
      if (rt.pty && !rt.pty.exited && rt.info.meta.blocker === "usage limit") {
        await resumeAfterLimit(d, rt)
        scheduleLimitResume(d)
        return d.view(rt)
      }
      if (rt.pty && !rt.pty.exited) return d.view(rt)
      // stopped before it ever started (it was queued): start it now, or queue it again.
      if (rt.pendingLaunch && !rt.info.pid && rt.info.exitCode === null) {
        launch(d, rt, rt.pendingLaunch)
        return d.view(rt)
      }
      const adapter = adapterFor(rt.info.agent)
      if (!existsSync(rt.info.worktreePath))
        throw new ArcoError("not_found", `Worktree ${rt.info.worktreePath} no longer exists.`)
      if (!adapter.canResume(rt.info)) {
        throw new ArcoError(
          "not_resumable",
          `arco never learned ${adapter.label}'s session id for ${rt.info.id}, so it can't resume it.`,
          `arco new --agent ${rt.info.agent}`,
        )
      }
      rt.mirror.write(`\x1b[2m[arco] resuming…\x1b[0m\r\n`)
      spawnAgent(d, rt, rt.info.agent !== "shell")
      return d.view(rt)
    },
    // a notification through every way the user set, now: says which reached them.
    "notify.test": async () => {
      // settings just changed are what's tested.
      d.cfg.at = 0
      return sendNotices(d, [
        {
          id: "test",
          kind: "approval",
          agent: "arco",
          title: "a test notification",
          project: null,
          text: "arco can reach you here",
          at: Date.now(),
        },
      ])
    },
    // a session's own choices: true or false, or null to follow the default in [sessions].
    "session.prefs": (_c, p: { id: string; prefs: Partial<Record<SessionPref, boolean | null>> }) => {
      const rt = d.rt(p.id)
      const given = (p.prefs ?? {}) as Record<string, unknown>
      const prefs = { ...((rt.info.meta.prefs as Record<string, boolean> | undefined) ?? {}) }
      for (const [k, v] of Object.entries(given)) {
        if (!SESSION_PREFS.includes(k as SessionPref))
          throw new ArcoError("invalid_arguments", `Unknown session setting ${k}; one of ${SESSION_PREFS.join(", ")}.`)
        if (v === null) delete prefs[k]
        else if (typeof v === "boolean") prefs[k] = v
        else throw new ArcoError("invalid_arguments", `${k} is true, false or null (the default).`)
      }
      d.setMeta(rt, { prefs })
      d.store.addEvent(rt.info.id, "prefs", given)
      // held by its limit now: turning resuming on or off schedules or cancels this reset's resume.
      if ("resumeAtLimitReset" in given && rt.info.meta.blocker === "usage limit") {
        d.setMeta(rt, {
          resumeAtReset: Boolean(rt.info.meta.limitReset) && sessionPref(rt.info.meta, "resumeAtLimitReset"),
        })
        scheduleLimitResume(d)
      }
      return d.view(rt)
    },
    // ask it to go on once its usage limit resets (on: false cancels that).
    "session.resumeAtReset": (_c, p: { id: string; on: boolean }) => {
      const rt = d.rt(p.id)
      if (p.on === false) {
        d.setMeta(rt, { resumeAtReset: false })
        d.store.addEvent(rt.info.id, "limit_resume_cancelled", {})
      } else {
        if (rt.info.meta.blocker !== "usage limit")
          throw new ArcoError("not_limited", `${rt.info.id} isn't held by a usage limit.`)
        const r = rt.info.meta.limitReset as LimitReset | null | undefined
        if (!r) {
          throw new ArcoError(
            "reset_unknown",
            `${adapterFor(rt.info.agent).label} didn't say when its limit resets, so arco can't wait for it. Once it has reset: arco resume ${rt.info.id}`,
          )
        }
        d.setMeta(rt, { resumeAtReset: true })
        d.store.addEvent(rt.info.id, "limit_resume_scheduled", { resetAt: r.at })
      }
      scheduleLimitResume(d)
      return d.view(rt)
    },
    "session.done": (_c, p: { id: string; summary?: string; done?: boolean }) => {
      const rt = d.rt(p.id)
      const done = p.done !== false
      d.patch(
        rt,
        { done, meta: { ...rt.info.meta, summary: p.summary ?? rt.info.meta.summary ?? null } },
        done ? "done" : "reopened",
      )
      if (done && rt.info.meta.autoReview && rt.info.kind === "task")
        void startReview(d, { id: rt.info.id, autoApply: true }).catch((e) => log("auto review failed", String(e)))
      scanReposOf(d, rt.info, 0)
      return d.view(rt)
    },
    "session.update": (_c, p: { id: string; title?: string; meta?: Record<string, unknown> }) => {
      const rt = d.rt(p.id)
      const patch: Partial<SessionInfo> = {}
      if (typeof p.title === "string") patch.title = p.title.slice(0, 80)
      if (p.meta && typeof p.meta === "object") patch.meta = { ...rt.info.meta, ...p.meta }
      d.patch(rt, patch)
      return d.view(rt)
    },
    // external: it was an agent arco didn't start, taken off the list (and listed again once it goes on). safe: refused
    // while it's at work or its worktree holds work that isn't committed (the arco agent removes only finished work).
    "session.remove": async (_c, p: { id: string; worktree?: boolean; deleteBranch?: boolean; safe?: boolean }) => {
      const ext = externalSession(d, p.id)
      if (ext) {
        forgetExternal(d, ext)
        return { ok: true, id: ext.id, external: true }
      }
      const rt = d.rt(p.id)
      if (p.safe) await refuseUnfinished(rt.info)
      await removeSession(d, rt, { worktree: p.worktree !== false, deleteBranch: Boolean(p.deleteBranch) })
      return { ok: true, id: rt.info.id, external: false }
    },
    // put a session out of sight until a time (null: back now). something it needs you for wakes it early.
    "session.snooze": (_c, p: { id: string; until: number | null }) => {
      const rt = d.rt(p.id)
      const until = p.until === null || p.until === undefined ? null : Number(p.until)
      if (until !== null && (!Number.isFinite(until) || until <= Date.now()))
        throw new ArcoError("invalid_arguments", "Snooze until a time to come.")
      d.setMeta(rt, { snoozedUntil: until })
      d.store.addEvent(rt.info.id, until ? "snoozed" : "unsnoozed", until ? { until } : { reason: "asked" })
      return d.view(rt)
    },
    // finished work's worktrees, removed (or, dryRun, what would be), and what's kept and why.
    clean: async (_c, p: { dryRun?: boolean; repoPath?: string }) => {
      const plan = await cleanPlan(d, typeof p?.repoPath === "string" ? path.resolve(p.repoPath) : null)
      if (!p?.dryRun) {
        for (const g of plan.go) {
          const rt = d.runtimes.get(g.id)
          if (rt) await removeSession(d, rt, { worktree: true, deleteBranch: g.deleteBranch })
        }
      }
      return { ...plan, dryRun: Boolean(p?.dryRun), bytes: plan.go.reduce((n, g) => n + (g.bytes ?? 0), 0) }
    },
    // messages for the agent's next turns: added, removed (by position, from 1) or cleared.
    "session.queue": async (_c, p: { id: string; text?: string; remove?: number; clear?: boolean }) => {
      const rt = d.rt(p.id)
      let q = queueOf(rt.info)
      if (p.clear) q = []
      const remove = p.remove
      if (typeof remove === "number") {
        if (remove < 1 || remove > q.length)
          throw new ArcoError(
            "not_found",
            `${rt.info.id}'s queue has no message ${remove}.`,
            `arco queue ${rt.info.id}`,
          )
        q = q.filter((_, k) => k !== remove - 1)
      }
      const text = typeof p.text === "string" ? p.text.trim() : ""
      if (text) q = [...q, text]
      d.setMeta(rt, { queue: q })
      // waiting now with nothing else to say first: it goes in at once.
      let sent = false
      if (
        text &&
        q.length === 1 &&
        rt.pty &&
        !rt.pty.exited &&
        rt.info.status === "waiting" &&
        !rt.info.attention &&
        typeof rt.info.meta.prPending !== "string"
      ) {
        await deliverQueue(d, rt)
        sent = !queueOf(rt.info).length
      }
      return { queue: queueOf(rt.info), sent }
    },
    // each checkpoint, and what its turn changed.
    "activity.events": (_c, p: { since?: number }): ActivityEvent[] =>
      d.store.listEventsSince(Number(p?.since ?? 0), ["review_requested", "review_ready", "merge", "pr"]).map((e) => ({
        sessionId: e.sessionId,
        ts: e.ts,
        type: e.type as ActivityEvent["type"],
        verdict: e.type === "review_ready" ? (e.data?.meta?.verdict ?? null) : undefined,
        status:
          e.type === "merge" || e.type === "pr"
            ? (e.data?.status ?? (e.type === "pr" && e.data?.url ? "opened" : null))
            : undefined,
      })),
    "session.events": (_c, p: { id: string; limit?: number }) => {
      const info = d.infoOf(p.id)
      return info.kind === "external" ? [] : d.store.listEvents(info.id, p.limit ?? 200)
    },
    "session.screen": async (_c, p: { id: string }) => {
      const rt = d.rt(p.id)
      await rt.mirror.snapshot(0)
      return { text: rt.mirror.screenText() }
    },
    "session.handoff": (_c, p: Parameters<typeof handoff>[1]) => handoff(d, p),
    "session.switch": (_c, p: Parameters<typeof switchSession>[1]) => switchSession(d, p),
    /** a session's own agent moves its conversation once its turn ends (move_conversation, asked in its chat). */
    "session.move": (_c, p: Parameters<typeof moveSession>[1]) => moveSession(d, p),
  } satisfies Record<string, Handler>
}

/** a session still at work, or with work in its own worktree that isn't committed: removing it would lose that. */
async function refuseUnfinished(i: SessionInfo) {
  if (["starting", "working", "queued"].includes(i.status))
    throw new ArcoError("agent_busy", `${i.id} is at work: wait for it to finish, or stop it first.`)
  if (!i.meta.ownsWorktree || !existsSync(i.worktreePath)) return
  const dirty: string[] = []
  for (const part of repoParts(i))
    dirty.push(
      ...(await G.git(["status", "--porcelain"], { cwd: part.worktreePath, allowFail: true })).stdout
        .split("\n")
        .filter(Boolean),
    )
  if (dirty.length)
    throw new ArcoError(
      "uncommitted_changes",
      `${i.id}'s worktree has ${dirty.length} ${dirty.length === 1 ? "file" : "files"} with uncommitted changes, which removing it would lose: merge it, or have it commit them, first.`,
    )
}
