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
import { restoreFiles } from "../../records/turns.ts"
import { partPath, repoParts, workspaceOf } from "../../coordination/workspace.ts"
import {
  mergeParts,
  partChanges,
  partsOf,
  partsPatch,
  partTurns,
  prParts,
  stackParts,
  syncParts,
  turnPartChanges,
} from "../parts.ts"
import type { ConflictReport } from "../../types.ts"
import { lookAtPr, prTargets } from "../prs.ts"
import { prLogs, prMerge, prRerun, prStatus, prUpdate } from "../prtools.ts"
import { applyReview, inject, startReview } from "../review.ts"
import { scanConflicts, scanReposOf, scheduleConflictScan, setChanged } from "../conflicts.ts"

export function changesHandlers(d: Daemon) {
  return {
    "session.turns": async (_c, p: { id: string }) => {
      const info = d.infoOf(p.id)
      partsOf(info)
      await d.turnChains.get(info.id)
      const lists = await partTurns(info)
      const turns = lists[0]!.turns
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
        const ch = await turnPartChanges(lists, t.n)
        const files = ch.flatMap((x) => x.files)
        out.push({
          n: t.n,
          at: t.at,
          commit: t.commit,
          note: notes[t.n] ?? (t.n === turns[0]?.n ? "as the agent found the files" : null),
          files: ch.length ? files.length : null,
          plus: ch.length ? files.reduce((s, f) => s + (f.additions ?? 0), 0) : null,
          minus: ch.length ? files.reduce((s, f) => s + (f.deletions ?? 0), 0) : null,
        })
      }
      return out
    },
    // what one turn changed, as the diff view shows it.
    "session.turnDiff": async (_c, p: { id: string; n: number; file?: string }) => {
      const info = d.infoOf(p.id)
      const ch = await turnPartChanges(await partTurns(info), Number(p.n))
      if (!ch.length)
        throw new ArcoError("not_found", `No turn ${p.n} with one before it to compare.`, `arco turns ${info.id}`)
      const { patch, truncated } = await partsPatch(ch, p.file)
      return { n: Number(p.n), from: ch[0]!.from, to: ch[0]!.to, files: ch.flatMap((x) => x.files), patch, truncated }
    },
    // the files back as they were after turn n; what was there first becomes a checkpoint (undo).
    "session.rewind": async (_c, p: { id: string; n: number; tell?: boolean }) => {
      const rt = d.rt(p.id)
      const i = rt.info
      partsOf(i)
      if (rt.pty && !rt.pty.exited && (i.status === "working" || i.status === "starting")) {
        throw new ArcoError(
          "busy",
          `${i.id} is in the middle of a turn: rewind once it's waiting, or stop it first.`,
          `arco stop ${i.id}`,
        )
      }
      const at = (await partTurns(i)).map((x) => ({ part: x.part, turn: x.turns.find((t) => t.n === Number(p.n)) }))
      const t = at[0]!.turn
      if (!t) throw new ArcoError("not_found", `${i.id} has no turn ${p.n}.`, `arco turns ${i.id}`)
      const saved = await d.checkpoint(rt, `before going back to turn ${t.n}`)
      const r = { restored: [] as string[], deleted: [] as string[] }
      for (const { part, turn } of at) {
        if (!turn) continue
        const back = await restoreFiles(part.worktreePath, turn.commit)
        r.restored.push(...back.restored.map((f) => partPath(part, f)))
        r.deleted.push(...back.deleted.map((f) => partPath(part, f)))
      }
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
      const changes = await partChanges(info)
      const first = changes.find((x) => x.base)
      if (!first) return { base: null, files: [], patch: "", truncated: false }
      const files = changes.flatMap((x) => x.files)
      const { patch, truncated } = await partsPatch(
        changes.map((x) => ({ part: x.part, from: x.base, to: x.snapshot })),
        p.file,
      )
      const plus = files.reduce((n, f) => n + (f.additions ?? 0), 0)
      const minus = files.reduce((n, f) => n + (f.deletions ?? 0), 0)
      setChanged(d, info.id, { files: files.length, plus, minus, at: Date.now() })
      // files another program held just now show as git last had them: the view says which.
      return {
        base: first.base,
        baseRef: info.baseRef,
        snapshot: first.snapshot,
        files,
        patch,
        truncated,
        held: changes.flatMap((x) => x.held),
      }
    },
    /** reviews, verdicts, merges and pull requests since a time, for the activity graphs. */
    "session.merge": async (
      _c,
      p: { id: string; into?: string; strategy?: M.MergeStrategy; message?: string; force?: boolean },
    ) => {
      const rt = d.rt(p.id)
      const i = rt.info
      if (workspaceOf(i)) {
        if (i.status === "working" && !p.force)
          throw new ArcoError("agent_busy", `${i.id} is in the middle of a turn.`, `arco merge ${i.id} --force`)
        const strategy = (p.strategy ?? "merge") as M.MergeStrategy
        if (!M.MERGE_STRATEGIES.includes(strategy))
          throw new ArcoError("invalid_arguments", `Unknown strategy ${strategy}. Use merge, squash or ff.`)
        const r = await mergeParts(i, { into: p.into, strategy, message: p.message })
        d.store.addEvent(i.id, "merge", r)
        if (r.status === "merged")
          d.patch(rt, { done: true, meta: { ...rt.info.meta, mergedInto: r.target, mergeCommit: r.commit } }, "merged")
        scanReposOf(d, i)
        return r
      }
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
      if (new Set(rts.map((r) => r.info.id)).size !== rts.length)
        throw new ArcoError("invalid_arguments", "A session is listed twice.")
      // with a task across several repositories: an integration branch in each repository they changed.
      if (rts.some((rt) => workspaceOf(rt.info))) {
        for (const { info: i } of rts) {
          if (i.status === "working" && !p.force)
            throw new ArcoError(
              "agent_busy",
              `${i.id} is in the middle of a turn.`,
              `arco stack ${ids.join(" ")} --into ${p.into} --force`,
            )
          for (const part of partsOf(i))
            if (await M.mergeInProgress(part.worktreePath))
              throw new ArcoError(
                "merge_in_progress",
                `${i.id} is still resolving a merge${part.name ? ` in ${part.name}` : ""}.`,
                `arco attach ${i.id}`,
              )
        }
        const r = await stackParts(
          rts.map((rt) => rt.info),
          { into: String(p.into), base: p.base, dryRun: p.dryRun },
        )
        if (p.dryRun) return r
        for (const rt of rts) {
          const mine = r.merged.filter((m) => m.id === rt.info.id)
          if (!mine.length) continue
          d.store.addEvent(rt.info.id, "stack", { target: r.target, repos: mine })
          d.setMeta(rt, { stackedInto: r.target })
        }
        for (const rt of rts) scanReposOf(d, rt.info)
        return r
      }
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
      if (workspaceOf(i)) {
        if (i.status === "working" && !p.force)
          throw new ArcoError("agent_busy", `${i.id} is in the middle of a turn.`, `arco sync ${i.id} --force`)
        const r = await syncParts(i, p.from)
        d.store.addEvent(i.id, "sync", r)
        const send = r.status === "conflict" && p.send !== false && Boolean(rt.pty && !rt.pty.exited)
        if (send) await inject(d, rt, M.conflictPrompt(p.from ?? i.baseRef ?? "its base", r.files), true)
        scanReposOf(d, i)
        return { ...r, sentToAgent: send }
      }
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
    // a session's pull request, for its agent: how it stands, failed checks' logs, run them again, merge, update.
    "pr.status": (_c, p: { id: string; repo?: string | null }) => prStatus(d, p),
    "pr.logs": (_c, p: { id: string; repo?: string | null; check?: string | null }) => prLogs(d, p),
    "pr.rerun": (_c, p: { id: string; repo?: string | null }) => prRerun(d, p),
    "pr.update": (_c, p: { id: string; repo?: string | null; rebase?: boolean }) => prUpdate(d, p),
    "pr.merge": (_c, p: { id: string; repo?: string | null; method?: string | null; auto?: boolean }) => prMerge(d, p),
    "session.pr": async (
      _c,
      p: { id: string; base?: string; title?: string; body?: string; draft?: boolean; dryRun?: boolean },
    ) => {
      const rt = d.rt(p.id)
      const i = rt.info
      if (workspaceOf(i)) {
        const r = await prParts(i, p)
        if (!p.dryRun) d.store.addEvent(i.id, "pr", r)
        return r
      }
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
      // a task across several repositories has one in each repository it sent.
      const across = Boolean(workspaceOf(i))
      const targets = prTargets(i)
      if (!targets.length)
        throw new ArcoError("no_branch", "Only sessions with their own branch have a pull request to watch.")
      const on = p.on !== false
      const prefs = { ...((i.meta.prefs as Record<string, boolean> | undefined) ?? {}), watchPr: on }
      d.setMeta(rt, { prefs, ...(on ? (across ? { prs: null } : { pr: null }) : {}) })
      if (!on) return d.view(rt)
      if (!Bun.which("gh"))
        throw new ArcoError("no_gh", "Watching a pull request needs GitHub's gh, signed in.", "gh auth login")
      let seen = false
      for (const t of targets) if ((await lookAtPr(d, rt, t))?.snapshot) seen = true
      if (!seen)
        throw new ArcoError(
          "no_pr",
          across
            ? `No pull request for ${i.branch} in any of its repositories yet: arco watches them once there are.`
            : `No pull request for ${i.branch} yet: arco watches it once there is one.`,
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
                .flatMap((s) => repoParts(s).map((x) => x.repoPath))
                .filter(Boolean),
            ),
          ]
      const out: ConflictReport[] = []
      for (const r of repos) out.push(await scanConflicts(d, r))
      return out
    },
  } satisfies Record<string, Handler>
}
