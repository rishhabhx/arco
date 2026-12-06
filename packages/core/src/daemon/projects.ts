/** Projects as the daemon shows them: their repositories, found and cached. */
import { existsSync } from "node:fs"
import type { Daemon } from "../daemon.ts"
import { ArcoError } from "../protocol.ts"
import { findRepos } from "../coordination/projects.ts"
import type { ProjectInfo, ProjectView } from "../types.ts"

/** A project with whether its folder is still there and the repositories in it (rescanned at most every 15 s). */
export function projectView(d: Daemon, p: ProjectInfo): ProjectView {
  const exists = existsSync(p.path)
  let scan = d.repoScans.get(p.path)
  if (exists && (!scan || Date.now() - scan.at > 15_000))
    d.repoScans.set(p.path, (scan = { at: Date.now(), repos: findRepos(p.path) }))
  return { ...p, exists, repos: exists ? scan!.repos : [] }
}

/** A project by id or name (names compare without case). */
export function findProject(d: Daemon, ref: unknown): ProjectInfo {
  const r = String(ref ?? "").trim()
  const all = d.store.listProjects()
  const p = all.find((x) => x.id === r) ?? all.find((x) => x.name.toLowerCase() === r.toLowerCase())
  if (!p)
    throw new ArcoError("not_found", r ? `No project ${r}.` : "Which project? Pass its name or id.", "arco project ls")
  return p
}
