/** The daemon's requests about sessions: starting, listing, typing into, changing, reviewing and putting them away. */
import path from "node:path"
import { existsSync } from "node:fs"
import type { Daemon } from "../../daemon.ts"
import { type Channel, type Handler, enc, log, queueOf } from "../shared.ts"
import { ArcoError, encodeData } from "../../protocol.ts"
import { answersQueries } from "../../terminal/pty.ts"
import { adapterFor } from "../../agents/adapters.ts"
import * as G from "../../git/git.ts"
import * as M from "../../git/merge.ts"
import { SESSION_PREFS, sessionPref, type SessionPref } from "../../platform/config.ts"
import type { ActivityEvent } from "../../records/activity.ts"
import type { LimitReset } from "../../accounts/limits.ts"
import { listTurns, restoreFiles, turnChanges } from "../../records/turns.ts"
import type { ConflictReport, CreateSessionParams, SessionInfo } from "../../types.ts"
import { resumeAfterLimit, scheduleLimitResume } from "../limits.ts"
import { sendNotices } from "../notices.ts"
import { cleanPlan, removeSession } from "../cleanup.ts"
import { deliverQueue, lookAtPr } from "../prs.ts"
import { createSession, spawnAgent } from "../processes.ts"
import { launch } from "../queue.ts"
import { applyReview, handoff, inject, startReview, switchSession } from "../review.ts"
import { scanConflicts, scheduleConflictScan, setChanged } from "../conflicts.ts"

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
      // A queued session keeps how it would have started, for resume.
      if (!rt.pty) d.patch(rt, { status: "stopped" })
      return { ok: true }
    },
    "session.resume": async (_c, p: { id: string }) => {
      const rt = d.rt(p.id)
      // Running, held by its usage limit: the user says it has reset, so it goes on now.
      if (rt.pty && !rt.pty.exited && rt.info.meta.blocker === "usage limit") {
        await resumeAfterLimit(d, rt)
        scheduleLimitResume(d)
        return d.view(rt)
      }
      if (rt.pty && !rt.pty.exited) return d.view(rt)
      // Stopped before it ever started (it was queued): start it now, or queue it again.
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
    // A notification through every way the user set, now: says which reached them.
    "notify.test": async () => {
      // Settings just changed are what's tested.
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
    // A session's own choices: true or false, or null to follow the default in [sessions].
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
      // Held by its limit now: turning resuming on or off schedules or cancels this reset's resume.
      if ("resumeAtLimitReset" in given && rt.info.meta.blocker === "usage limit") {
        d.setMeta(rt, {
          resumeAtReset: Boolean(rt.info.meta.limitReset) && sessionPref(rt.info.meta, "resumeAtLimitReset"),
        })
        scheduleLimitResume(d)
      }
      return d.view(rt)
    },
    // Ask it to go on once its usage limit resets (on: false cancels that).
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
      if (rt.info.repoPath) scheduleConflictScan(d, rt.info.repoPath, 0)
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
    "session.remove": async (_c, p: { id: string; worktree?: boolean; deleteBranch?: boolean }) => {
      await removeSession(d, d.rt(p.id), { worktree: p.worktree !== false, deleteBranch: Boolean(p.deleteBranch) })
      return { ok: true }
    },
    // Put a session out of sight until a time (null: back now). Something it needs you for wakes it early.
    "session.snooze": (_c, p: { id: string; until: number | null }) => {
      const rt = d.rt(p.id)
      const until = p.until === null || p.until === undefined ? null : Number(p.until)
      if (until !== null && (!Number.isFinite(until) || until <= Date.now()))
        throw new ArcoError("invalid_arguments", "Snooze until a time to come.")
      d.setMeta(rt, { snoozedUntil: until })
      d.store.addEvent(rt.info.id, until ? "snoozed" : "unsnoozed", until ? { until } : { reason: "asked" })
      return d.view(rt)
    },
    // Finished work's worktrees, removed (or, dryRun, what would be), and what's kept and why.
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
    // Messages for the agent's next turns: added, removed (by position, from 1) or cleared.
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
      // Waiting now with nothing else to say first: it goes in at once.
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
    // Each checkpoint, and what its turn changed.
    "session.turns": async (_c, p: { id: string }) => {
      const info = d.infoOf(p.id)
      if (!info.repoPath) throw new ArcoError("not_a_repo", "This session is not in a git repository.")
      await d.turnChains.get(info.id)
      const turns = await listTurns(info.repoPath, info.id)
      const notes = (info.meta.turnNotes as Record<string, string> | undefined) ?? {}
      const out: {
        n: number
        at: number
        commit: string
        note: string | null
        files: number | null
        plus: number | null
        minus: number | null
      }[] = []
      for (const t of turns) {
        const ch = await turnChanges(info.repoPath, turns, t.n)
        out.push({
          n: t.n,
          at: t.at,
          commit: t.commit,
          note: notes[t.n] ?? (t.n === turns[0]?.n ? "as the agent found the files" : null),
          files: ch ? ch.files.length : null,
          plus: ch ? ch.files.reduce((s, f) => s + (f.additions ?? 0), 0) : null,
          minus: ch ? ch.files.reduce((s, f) => s + (f.deletions ?? 0), 0) : null,
        })
      }
      return out
    },
    // What one turn changed, as the diff view shows it.
    "session.turnDiff": async (_c, p: { id: string; n: number; file?: string }) => {
      const info = d.infoOf(p.id)
      if (!info.repoPath) throw new ArcoError("not_a_repo", "This session is not in a git repository.")
      const turns = await listTurns(info.repoPath, info.id)
      const ch = await turnChanges(info.repoPath, turns, Number(p.n))
      if (!ch)
        throw new ArcoError("not_found", `No turn ${p.n} with one before it to compare.`, `arco turns ${info.id}`)
      const { patch, truncated } = await G.diffPatch(info.repoPath, ch.from, ch.to, p.file)
      return { n: Number(p.n), from: ch.from, to: ch.to, files: ch.files, patch, truncated }
    },
    // The files back as they were after turn n; what was there first becomes a checkpoint (undo).
    "session.rewind": async (_c, p: { id: string; n: number; tell?: boolean }) => {
      const rt = d.rt(p.id)
      const i = rt.info
      if (!i.repoPath) throw new ArcoError("not_a_repo", "This session is not in a git repository.")
      if (rt.pty && !rt.pty.exited && (i.status === "working" || i.status === "starting")) {
        throw new ArcoError(
          "busy",
          `${i.id} is in the middle of a turn: rewind once it's waiting, or stop it first.`,
          `arco stop ${i.id}`,
        )
      }
      const turns = await listTurns(i.repoPath, i.id)
      const t = turns.find((x) => x.n === Number(p.n))
      if (!t) throw new ArcoError("not_found", `${i.id} has no turn ${p.n}.`, `arco turns ${i.id}`)
      const saved = await d.checkpoint(rt, `before going back to turn ${t.n}`)
      const r = await restoreFiles(i.worktreePath, t.commit)
      d.store.addEvent(i.id, "rewound", { to: t.n, saved, restored: r.restored.length, deleted: r.deleted.length })
      let told = false
      if (
        p.tell !== false &&
        rt.pty &&
        !rt.pty.exited &&
        i.status === "waiting" &&
        !i.attention &&
        r.restored.length + r.deleted.length
      ) {
        const n = r.restored.length + r.deleted.length
        await inject(
          d,
          rt,
          `The user put this worktree's files back to how they were after turn ${t.n}, undoing what came after (${n} ${n === 1 ? "file" : "files"}). Your conversation still remembers the later work, but the files no longer have it: read them again before you go on, and don't redo what was undone unless asked.`,
          true,
        )
          .then(() => (told = true))
          .catch(() => {})
      }
      return { to: t.n, saved, told, ...r }
    },
    "session.diff": async (_c, p: { id: string; file?: string }) => {
      const info = d.infoOf(p.id)
      if (!info.repoPath) throw new ArcoError("not_a_repo", "This session is not in a git repository.")
      const snap = await G.snapshot(info.worktreePath, `refs/arco/snapshots/${info.id}`)
      const base = (info.baseRef && (await G.mergeBase(info.worktreePath, info.baseRef, snap.commit))) ?? snap.head
      if (!base) return { base: null, files: [], patch: "", truncated: false }
      const files = await G.changedFiles(info.worktreePath, base, snap.commit)
      const { patch, truncated } = await G.diffPatch(info.worktreePath, base, snap.commit, p.file)
      const plus = files.reduce((n, f) => n + (f.additions ?? 0), 0)
      const minus = files.reduce((n, f) => n + (f.deletions ?? 0), 0)
      setChanged(d, info.id, { files: files.length, plus, minus, at: Date.now() })
      return { base, baseRef: info.baseRef, snapshot: snap.commit, files, patch, truncated }
    },
    /** Reviews, verdicts, merges and pull requests since a time, for the activity graphs. */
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
    "session.merge": async (
      _c,
      p: { id: string; into?: string; strategy?: M.MergeStrategy; message?: string; force?: boolean },
    ) => {
      const rt = d.rt(p.id)
      const i = rt.info
      if (!i.repoPath || !i.branch)
        throw new ArcoError("no_branch", "Only sessions with their own branch can be merged.")
      if (i.status === "working" && !p.force)
        throw new ArcoError("agent_busy", `${i.id} is in the middle of a turn.`, `arco merge ${i.id} --force`)
      if (await M.mergeInProgress(i.worktreePath))
        throw new ArcoError("merge_in_progress", `${i.id} is still resolving a merge.`, `arco attach ${i.id}`)
      const target = await M.localBranch(i.repoPath, p.into ?? i.baseRef)
      if (!target)
        throw new ArcoError(
          "invalid_arguments",
          "Which local branch should this go into?",
          `arco merge ${i.id} --into main`,
        )
      const strategy = (p.strategy ?? "merge") as M.MergeStrategy
      if (!M.MERGE_STRATEGIES.includes(strategy))
        throw new ArcoError("invalid_arguments", `Unknown strategy ${strategy}. Use merge, squash or ff.`)
      const pending = await M.commitPending(i.worktreePath, i.title)
      const message = p.message ?? (strategy === "squash" ? i.title : `Merge ${i.branch}: ${i.title}`)
      const r = await M.mergeInto({ repoRoot: i.repoPath, source: pending.head, target, strategy, message })
      d.store.addEvent(i.id, "merge", r)
      if (r.status === "merged")
        d.patch(rt, { done: true, meta: { ...rt.info.meta, mergedInto: target, mergeCommit: r.commit } }, "merged")
      scheduleConflictScan(d, i.repoPath)
      return { ...r, committedPending: pending.committed }
    },
    "session.stack": async (
      _c,
      p: { ids: string[]; into?: string; base?: string; dryRun?: boolean; force?: boolean },
    ) => {
      const ids: string[] = Array.isArray(p.ids) ? p.ids : []
      if (!ids.length) throw new ArcoError("missing_argument", "Which sessions? Pass their ids.", "arco ls")
      if (!p.into)
        throw new ArcoError(
          "missing_argument",
          "Which branch should they be stacked on?",
          `arco stack ${ids.join(" ")} --into integration`,
        )
      const rts = ids.map((id) => d.rt(id))
      const repoRoot = rts[0]!.info.repoPath
      for (const rt of rts) {
        const i = rt.info
        if (!i.repoPath || !i.branch) throw new ArcoError("no_branch", `${i.id} has no branch of its own to stack.`)
        if (i.repoPath !== repoRoot)
          throw new ArcoError("invalid_arguments", `${i.id} is in another repository (${i.repoPath}).`)
        if (i.status === "working" && !p.force)
          throw new ArcoError(
            "agent_busy",
            `${i.id} is in the middle of a turn.`,
            `arco stack ${ids.join(" ")} --into ${p.into} --force`,
          )
        if (await M.mergeInProgress(i.worktreePath))
          throw new ArcoError("merge_in_progress", `${i.id} is still resolving a merge.`, `arco attach ${i.id}`)
      }
      if (new Set(rts.map((r) => r.info.id)).size !== rts.length)
        throw new ArcoError("invalid_arguments", "A session is listed twice.")
      const root = repoRoot!
      const target = String(p.into)
      let tip = await G.resolveRef(root, `refs/heads/${target}`)
      let created: string | null = null
      if (!tip) {
        const from = p.base ?? rts[0]!.info.baseRef
        const at = from ? await G.resolveRef(root, from) : null
        if (!at)
          throw new ArcoError(
            "invalid_arguments",
            `${target} doesn't exist yet; say where to start it.`,
            `arco stack ${ids.join(" ")} --into ${target} --base main`,
          )
        await M.checkNewBranch(root, target)
        created = from
        tip = at
      }

      // Plan on snapshots (temp index: nothing in the worktrees changes), then do it for real.
      const snaps = await Promise.all(
        rts.map(async (rt) => ({
          id: rt.info.id,
          commit: (await G.snapshot(rt.info.worktreePath, `refs/arco/snapshots/${rt.info.id}`)).commit,
        })),
      )
      const plan = await M.planStack(root, tip, snaps)
      if (p.dryRun) return { target, created, dryRun: true, order: plan.order, merged: [], conflicts: plan.conflicts }

      if (created) await M.createBranch(root, target, tip)
      const merged: unknown[] = []
      const conflicts = [...plan.conflicts]
      for (const id of plan.order) {
        const rt = d.rt(id)
        const i = rt.info
        const pending = await M.commitPending(i.worktreePath, i.title)
        const r = await M.mergeInto({
          repoRoot: root,
          source: pending.head,
          target,
          strategy: "merge",
          message: `Merge ${i.branch}: ${i.title}`,
        })
        d.store.addEvent(id, "stack", r)
        if (r.status === "conflict") {
          // The plan said it would merge but git disagrees (something moved meanwhile). A conflict
          // changes nothing, so carry on with the rest.
          conflicts.push({ id, files: r.files })
          continue
        }
        merged.push({ id, ...r, committedPending: pending.committed })
        d.setMeta(rt, { stackedInto: target })
      }
      scheduleConflictScan(d, root)
      return { target, created, dryRun: false, order: plan.order, merged, conflicts }
    },
    "session.sync": async (_c, p: { id: string; from?: string; send?: boolean; force?: boolean }) => {
      const rt = d.rt(p.id)
      const i = rt.info
      const base = p.from ?? i.baseRef
      if (!i.repoPath || !base) throw new ArcoError("no_branch", "This session has no base to bring in.")
      if (i.status === "working" && !p.force)
        throw new ArcoError("agent_busy", `${i.id} is in the middle of a turn.`, `arco sync ${i.id} --force`)
      await M.commitPending(i.worktreePath, `${i.title} (work in progress)`)
      const r = await M.syncFromBase(i.worktreePath, base, `Merge ${base} into ${i.branch ?? "HEAD"}`)
      d.store.addEvent(i.id, "sync", r)
      const live = Boolean(rt.pty && !rt.pty.exited)
      const send = r.status === "conflict" && p.send !== false && live
      if (send) await inject(d, rt, M.conflictPrompt(base, (r as { files: string[] }).files), true)
      scheduleConflictScan(d, i.repoPath)
      return { ...r, sentToAgent: send }
    },
    "session.pr": async (
      _c,
      p: { id: string; base?: string; title?: string; body?: string; draft?: boolean; dryRun?: boolean },
    ) => {
      const rt = d.rt(p.id)
      const i = rt.info
      if (!i.repoPath || !i.branch)
        throw new ArcoError("no_branch", "Only sessions with their own branch can become a pull request.")
      const base = p.base ?? (await M.localBranch(i.repoPath, i.baseRef)) ?? i.baseRef
      if (!base)
        throw new ArcoError(
          "invalid_arguments",
          "Which branch should the pull request target?",
          `arco pr ${i.id} --base main`,
        )
      if (!p.dryRun) await M.commitPending(i.worktreePath, i.title)
      const r = await M.openPullRequest({
        worktree: i.worktreePath,
        branch: i.branch,
        base,
        title: p.title ?? i.title,
        body: p.body ?? i.prompt ?? i.title,
        draft: p.draft,
        dryRun: p.dryRun,
      })
      if (!p.dryRun) d.store.addEvent(i.id, "pr", r)
      return r
    },
    // Watch (or stop watching) the pull request of a session's branch; watching looks at it now.
    "session.watchPr": async (_c, p: { id: string; on: boolean }) => {
      const rt = d.rt(p.id)
      const i = rt.info
      if (!i.branch || !i.repoPath)
        throw new ArcoError("no_branch", "Only sessions with their own branch have a pull request to watch.")
      const on = p.on !== false
      const prefs = { ...((i.meta.prefs as Record<string, boolean> | undefined) ?? {}), watchPr: on }
      d.setMeta(rt, { prefs, ...(on ? { pr: null } : {}) })
      if (!on) return d.view(rt)
      if (!Bun.which("gh"))
        throw new ArcoError("no_gh", "Watching a pull request needs GitHub's gh, signed in.", "gh auth login")
      const w = await lookAtPr(d, rt)
      if (!w?.snapshot)
        throw new ArcoError(
          "no_pr",
          `No pull request for ${i.branch} yet: arco watches it once there is one.`,
          `arco pr ${i.id}`,
        )
      return d.view(rt)
    },
    "session.review": (_c, p: Parameters<typeof startReview>[1]) => startReview(d, p),
    "session.handoff": (_c, p: Parameters<typeof handoff>[1]) => handoff(d, p),
    "session.switch": (_c, p: Parameters<typeof switchSession>[1]) => switchSession(d, p),
    "review.apply": (_c, p: { id: string }) => applyReview(d, p.id),
    "conflicts.scan": async (_c, p: { repoPath?: string }) => {
      const repos = p.repoPath
        ? [path.resolve(p.repoPath)]
        : [
            ...new Set(
              d
                .allSessions()
                .map((s) => s.repoPath)
                .filter(Boolean) as string[],
            ),
          ]
      const out: ConflictReport[] = []
      for (const r of repos) out.push(await scanConflicts(d, r))
      return out
    },
  } satisfies Record<string, Handler>
}
