/**
 * the daemon's requests about what sessions changed: diffs and turns, rewinding, merging,
 * stacking and syncing branches, pull requests, reviews and conflicts.
 */
import path from "node:path"
import type { Daemon } from "../../daemon.ts"
import type { Handler } from "../shared.ts"
import { ArcoError } from "../../protocol.ts"
import * as G from "../../git/git.ts"
import * as M from "../../git/merge.ts"
import { listTurns, restoreFiles, turnChanges } from "../../records/turns.ts"
import type { ConflictReport } from "../../types.ts"
import { lookAtPr } from "../prs.ts"
import { applyReview, inject, startReview } from "../review.ts"
import { scanConflicts, scheduleConflictScan, setChanged } from "../conflicts.ts"

export function changesHandlers(d: Daemon) {
  return {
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
    // what one turn changed, as the diff view shows it.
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
    // the files back as they were after turn n; what was there first becomes a checkpoint (undo).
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
      // files another program held just now show as git last had them: the view says which.
      return { base, baseRef: info.baseRef, snapshot: snap.commit, files, patch, truncated, held: snap.held ?? [] }
    },
    /** reviews, verdicts, merges and pull requests since a time, for the activity graphs. */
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

      // plan on snapshots (temp index: nothing in the worktrees changes), then do it for real.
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
          // the plan said it would merge but git disagrees (something moved meanwhile). a conflict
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
    // watch (or stop watching) the pull request of a session's branch; watching looks at it now.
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
