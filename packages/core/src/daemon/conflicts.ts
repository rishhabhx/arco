import { existsSync } from "node:fs"
import type { Daemon } from "../daemon.ts"
import { log } from "./shared.ts"
import * as G from "../git/git.ts"
import { samePath } from "../coordination/projects.ts"
import { roleOf } from "../coordination/subagents.ts"
import { repoParts, workspaceOf } from "../coordination/workspace.ts"
import { LIVE_STATUSES, type ConflictReport, type SessionInfo } from "../types.ts"

export function scheduleConflictScan(d: Daemon, repoPath: string, delay = 1500) {
  const t = d.conflictTimers.get(repoPath)
  if (t) clearTimeout(t)
  d.conflictTimers.set(
    repoPath,
    setTimeout(() => {
      d.conflictTimers.delete(repoPath)
      void scanConflicts(d, repoPath).catch((e) => log("conflict scan failed", String(e)))
    }, delay),
  )
}

/** sessions whose files count for conflicts, grouped by the checkout they edit. */
export function checkouts(
  d: Daemon,
  repoPath: string,
): { path: string; baseRef: string | null; sessions: SessionInfo[]; live: number }[] {
  const all: SessionInfo[] = []
  for (const r of d.runtimes.values()) {
    const i = r.info
    // review worktrees are detached snapshots and never merge; logins have no code.
    if ((i.kind !== "task" && i.kind !== "shell") || roleOf(i) === "research") continue
    // a task across several repositories counts in each, with its worktree of that one.
    const part = repoParts(i).find((x) => x.repoPath === repoPath)
    if (!part || !existsSync(part.worktreePath)) continue
    all.push(
      part.name
        ? { ...d.view(r), repoPath, worktreePath: part.worktreePath, branch: part.branch, baseRef: part.baseRef }
        : d.view(r),
    )
  }
  for (const i of d.external.values()) {
    if (i.repoPath === repoPath && i.status !== "idle" && existsSync(i.worktreePath)) all.push(i)
  }
  const groups: { path: string; baseRef: string | null; sessions: SessionInfo[]; live: number }[] = []
  for (const s of all) {
    let g = groups.find((x) => samePath(x.path, s.worktreePath))
    if (!g) groups.push((g = { path: s.worktreePath, baseRef: s.baseRef, sessions: [], live: 0 }))
    g.sessions.push(s)
    if (LIVE_STATUSES.includes(s.status)) g.live++
    if (!g.baseRef && s.baseRef) g.baseRef = s.baseRef
  }
  return groups
}

/** a scan of each repository the session works in, a moment from now. */
export function scanReposOf(d: Daemon, info: SessionInfo, delay?: number) {
  for (const part of repoParts(info)) scheduleConflictScan(d, part.repoPath, delay)
}

type Changed = { files: number; plus: number; minus: number; at: number }

/** what a session changed, as lists show it; a task across several repositories adds up what each scan of one found. */
export function setChanged(d: Daemon, id: string, changed: Changed, repoPath?: string) {
  const rt = d.runtimes.get(id)
  if (rt && repoPath && workspaceOf(rt.info)) {
    const parts = { ...((rt.info.meta.changedParts as Record<string, Changed> | undefined) ?? {}), [repoPath]: changed }
    const all = Object.values(parts)
    const sum = (k: "files" | "plus" | "minus") => all.reduce((n, x) => n + x[k], 0)
    return d.setMeta(rt, {
      changedParts: parts,
      changed: { files: sum("files"), plus: sum("plus"), minus: sum("minus"), at: changed.at },
    })
  }
  if (rt) return d.setMeta(rt, { changed })
  const ext = d.external.get(id)
  if (ext) {
    const next = { ...ext, meta: { ...ext.meta, changed } }
    d.external.set(id, next)
    d.emit("session.updated", next)
  }
}

export async function scanConflicts(d: Daemon, repoPath: string): Promise<ConflictReport> {
  const groups = checkouts(d, repoPath)
  const report: ConflictReport = {
    repoPath,
    scannedAt: Date.now(),
    overlaps: [],
    shared: [],
    conflicts: [],
    baseConflicts: [],
    errors: [],
  }
  // two live agents in one checkout edit the same files on disk with no isolation at all.
  for (const g of groups) {
    const live = g.sessions.filter((s) => LIVE_STATUSES.includes(s.status))
    if (live.length > 1) report.shared.push({ path: g.path, sessions: live.map((s) => s.id) })
  }
  const snaps = new Map<string, { commit: string; files: Set<string>; sessions: string[] }>()
  for (const g of groups) {
    const ids = g.sessions.map((s) => s.id)
    const key = ids[0]!
    try {
      const snap = await G.snapshot(g.path, `refs/arco/snapshots/${key}`)
      const base = g.baseRef ? await G.mergeBase(g.path, g.baseRef, snap.commit) : snap.head
      const files = base ? await G.changedFiles(g.path, base, snap.commit) : []
      snaps.set(key, { commit: snap.commit, files: new Set(files.map((f) => f.path)), sessions: ids })
      const plus = files.reduce((n, f) => n + (f.additions ?? 0), 0)
      const minus = files.reduce((n, f) => n + (f.deletions ?? 0), 0)
      for (const id of ids) setChanged(d, id, { files: files.length, plus, minus, at: Date.now() }, repoPath)
      if (g.baseRef && files.length) {
        const tip = await G.resolveRef(repoPath, g.baseRef)
        if (tip) {
          const m = await G.predictMerge(repoPath, snap.commit, tip)
          if (!m.clean)
            for (const id of ids) report.baseConflicts.push({ session: id, baseRef: g.baseRef, files: m.files })
        }
      }
    } catch (e) {
      report.errors.push({ session: key, message: (e as Error).message })
    }
  }
  const byFile = new Map<string, string[]>()
  for (const [key, s] of snaps) for (const f of s.files) byFile.set(f, [...(byFile.get(f) ?? []), key])
  const multi = [...byFile].filter(([, keys]) => keys.length > 1)
  report.overlaps = multi.map(([p, keys]) => ({ path: p, sessions: keys.flatMap((k) => snaps.get(k)!.sessions) }))
  const pairs = new Set<string>()
  for (const [, keys] of multi)
    for (let i = 0; i < keys.length; i++) for (let j = i + 1; j < keys.length; j++) pairs.add(`${keys[i]}|${keys[j]}`)
  for (const key of pairs) {
    const [a, b] = key.split("|") as [string, string]
    try {
      const m = await G.predictMerge(repoPath, snaps.get(a)!.commit, snaps.get(b)!.commit)
      if (!m.clean)
        for (const sa of snaps.get(a)!.sessions)
          for (const sb of snaps.get(b)!.sessions) report.conflicts.push({ a: sa, b: sb, files: m.files })
    } catch (e) {
      report.errors.push({ session: a, message: (e as Error).message })
    }
  }
  d.conflicts.set(repoPath, report)
  d.emit("conflicts.updated", report)
  return report
}
