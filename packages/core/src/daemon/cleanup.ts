import { existsSync, rmSync } from "node:fs"
import type { Daemon } from "../daemon.ts"
import { type Runtime, dirSize, log, prsState } from "./shared.ts"
import { paths } from "../platform/paths.ts"
import * as G from "../git/git.ts"
import { samePath } from "../coordination/projects.ts"
import type { SessionInfo } from "../types.ts"
import { chatFile } from "../chat/log.ts"
import { removeTaskFolder, repoParts, workspaceOf } from "../coordination/workspace.ts"

/** stops the session's agent, takes its views off it, and removes it (and its worktree, when arco made it). */
export async function removeSession(d: Daemon, rt: Runtime, opts: { worktree: boolean; deleteBranch: boolean }) {
  rt.stopRequested = true
  rt.pty?.kill(true)
  rt.chat?.stop()
  for (const ch of [...rt.channels]) {
    d.send(ch.conn, { t: "evt", event: "session.exit", data: { id: rt.info.id, channel: ch.id, code: null } })
    d.dropChannel(ch)
  }
  const ws = workspaceOf(rt.info)
  if (opts.worktree && rt.info.meta.ownsWorktree && (rt.info.repoPath || ws)) {
    await Bun.sleep(300)
    if (ws) await removeTaskFolder(ws, rt.info.worktreePath, { deleteBranch: opts.deleteBranch })
    else
      await G.removeWorktree(rt.info.repoPath!, rt.info.worktreePath, {
        deleteBranch: opts.deleteBranch ? rt.info.branch : null,
      })
    for (const part of repoParts(rt.info))
      await G.git(["update-ref", "-d", `refs/arco/snapshots/${rt.info.id}`], { cwd: part.repoPath, allowFail: true })
  }
  for (const part of repoParts(rt.info)) {
    const r = await G.git(["for-each-ref", "--format=%(refname)", `refs/arco/turns/${rt.info.id}/`], {
      cwd: part.repoPath,
      allowFail: true,
    })
    for (const ref of r.stdout.split("\n").filter(Boolean))
      await G.git(["update-ref", "-d", ref], { cwd: part.repoPath, allowFail: true })
  }
  rt.mirror.dispose()
  // its conversation stays where its agent keeps it: removed, it isn't listed again as an agent arco didn't start.
  d.forgotten.forget(rt.info.agentSessionId)
  d.runtimes.delete(rt.info.id)
  d.store.deleteSession(rt.info.id)
  // on Windows a file can stay held a moment after its process ended (the agent, its hook): tried again, and what
  // still can't go is left, not a failed removal.
  const gone = (p: string, recursive = false) => {
    try {
      rmSync(p, { recursive, force: true, maxRetries: 5, retryDelay: 100 })
    } catch (e) {
      log("remove", `${p}: ${(e as Error).message}`)
    }
  }
  gone(paths.sessionDir(rt.info.id), true)
  // a chat's conversation goes with it.
  gone(chatFile(rt.info.id))
  gone(chatFile(rt.info.id).replace(/\.jsonl$/, "-instructions.md"))
  d.emit("session.removed", { id: rt.info.id })
}

/**
 * what arco clean would remove: worktrees arco made for work that's finished (marked done, its
 * pull request merged or closed, its branch merged, or a review that's over) and not running.
 * anything with uncommitted or untracked changes stays, and says so. its branch goes only when
 * merged; otherwise the branch, and every commit on it, stays.
 */
export async function cleanPlan(d: Daemon, repoPath: string | null) {
  const go: { id: string; title: string; path: string; why: string; bytes: number | null; deleteBranch: boolean }[] = []
  const keep: { id: string; title: string; path: string; why: string }[] = []
  for (const rt of d.runtimes.values()) {
    const i = rt.info
    const parts = repoParts(i)
    if (
      !["task", "shell", "review"].includes(i.kind) ||
      !i.meta.ownsWorktree ||
      !parts.length ||
      !existsSync(i.worktreePath)
    )
      continue
    if (repoPath && !parts.some((x) => samePath(x.repoPath, repoPath))) continue
    if ((rt.pty && !rt.pty.exited) || i.status === "queued") continue
    // a task across several repositories: once each of its pull requests is.
    const prState = prsState(i)
    // a task across several repositories is merged once its branch is in every one.
    let merged = parts.length > 0
    for (const x of parts)
      merged &&= Boolean(
        x.branch &&
          x.baseRef &&
          (await branchLanded({
            ...i,
            repoPath: x.repoPath,
            worktreePath: x.worktreePath,
            branch: x.branch,
            baseRef: x.baseRef,
            meta: { ...i.meta, startCommit: x.startCommit },
          })),
      )
    const why = i.done
      ? "marked done"
      : prState === "MERGED"
        ? "its pull request was merged"
        : prState === "CLOSED"
          ? "its pull request was closed"
          : merged
            ? "its branch was merged"
            : i.kind === "review"
              ? "a review that's over"
              : null
    if (!why) continue
    const dirty: string[] = []
    for (const x of parts)
      dirty.push(
        ...(await G.git(["status", "--porcelain"], { cwd: x.worktreePath, allowFail: true })).stdout
          .split("\n")
          .filter(Boolean),
      )
    if (dirty.length) {
      keep.push({
        id: i.id,
        title: i.title,
        path: i.worktreePath,
        why: `${dirty.length} ${dirty.length === 1 ? "file has" : "files have"} uncommitted changes`,
      })
      continue
    }
    go.push({
      id: i.id,
      title: i.title,
      path: i.worktreePath,
      why,
      bytes: dirSize(i.worktreePath),
      deleteBranch: merged && i.kind !== "review",
    })
  }
  return { go, keep }
}

/** the session's branch made commits, and every one of them is in its base. */
export async function branchLanded(i: SessionInfo): Promise<boolean> {
  const cwd = i.repoPath!
  // where it started: recorded when the worktree was made, else the oldest entry of the branch's reflog.
  let start = typeof i.meta.startCommit === "string" ? i.meta.startCommit : null
  if (!start)
    start =
      (await G.git(["reflog", "show", "--format=%H", i.branch!], { cwd, allowFail: true })).stdout
        .trim()
        .split("\n")
        .pop() || null
  if (!start) return false
  const made = await G.git(["rev-list", "--count", `${start}..${i.branch}`], { cwd, allowFail: true })
  const ahead = await G.git(["rev-list", "--count", `${i.baseRef}..${i.branch}`], { cwd, allowFail: true })
  if (made.code !== 0 || ahead.code !== 0) return false
  // a branch that never did anything hasn't landed.
  return Number(made.stdout.trim()) > 0 && ahead.stdout.trim() === "0"
}

/** snoozes that have run out end; the session comes back into sight. */
export function wakeSnoozed(d: Daemon) {
  const now = Date.now()
  for (const rt of d.runtimes.values()) {
    const until = rt.info.meta.snoozedUntil
    if (typeof until === "number" && until <= now) {
      d.setMeta(rt, { snoozedUntil: null })
      d.store.addEvent(rt.info.id, "unsnoozed", { reason: "time" })
    }
  }
}
