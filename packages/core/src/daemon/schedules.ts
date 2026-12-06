/** schedules: prompts and pipelines that start by themselves, every so often. */
import path from "node:path"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import type { Daemon } from "../daemon.ts"
import { ACTIVE, log, shortId } from "./shared.ts"
import { ensureDir, paths } from "../platform/paths.ts"
import { ArcoError } from "../protocol.ts"
import { loadRepoConfig } from "../platform/config.ts"
import { checkSchedule, dueAfter, parseEvery, type ScheduleDef } from "../coordination/schedules.ts"
import { BUILTIN_PIPELINES, resolvePipeline } from "../coordination/pipeline.ts"
import { findRepos } from "../coordination/projects.ts"
import type { AgentKind, CreateSessionParams } from "../types.ts"
import { createSession } from "./processes.ts"

/** when each schedule was first seen and last run, and its last run's session (or pipeline run). */
export function scheduleState(): Record<string, { seen: number; last: number | null; started: string | null }> {
  try {
    return JSON.parse(readFileSync(path.join(paths.home, "schedules.json"), "utf8"))
  } catch {
    return {}
  }
}

/** the schedules in the repositories of the user's saved projects (or one repository), checked. */
export function schedulesIn(d: Daemon, repos?: string[]) {
  const roots = repos ?? [
    ...new Set(d.store.listProjects().flatMap((p) => (existsSync(p.path) ? findRepos(p.path).map((r) => r.path) : []))),
  ]
  const out: { repo: string; key: string; def: ScheduleDef; error: string | null }[] = []
  for (const repo of roots) {
    let cfg: ReturnType<typeof loadRepoConfig>
    try {
      cfg = loadRepoConfig(repo)
    } catch (e) {
      out.push({ repo, key: `${repo}::`, def: { name: "?", every: "" }, error: (e as Error).message })
      continue
    }
    const pipelines = [...BUILTIN_PIPELINES.map((p) => p.name), ...Object.keys(cfg.pipelines ?? {})]
    for (const def of Array.isArray(cfg.schedules) ? cfg.schedules : []) {
      out.push({ repo, key: `${path.resolve(repo)}::${def.name}`, def, error: checkSchedule(def, pipelines) })
    }
  }
  return out
}

/**
 * starts each schedule that's due (its time has come since its last run, or since arco first
 * saw it). skipped, and counted as run, when its previous run is still at work. `now` runs one
 * by name at once.
 */
export async function runSchedules(d: Daemon, force?: { repo: string; name: string }) {
  if (d.stopping || (d.scheduling && !force)) return []
  d.scheduling = true
  const started: { name: string; repo: string; id: string; kind: "session" | "pipeline" }[] = []
  try {
    const state = scheduleState()
    const now = Date.now()
    for (const s of schedulesIn(d, force ? [force.repo] : undefined)) {
      if (force && s.def.name !== force.name) continue
      if (s.error) {
        if (force) throw new ArcoError("invalid_schedule", s.error)
        continue
      }
      const st = state[s.key]
      if (!st && !force) {
        // first seen now: it waits for its first time.
        state[s.key] = { seen: now, last: null, started: null }
        continue
      }
      if (!force && now < dueAfter(parseEvery(s.def.every)!, st!.last ?? st!.seen)) continue
      const prev = st?.started ? d.runtimes.get(st.started) : undefined
      if (!force && prev && !prev.info.done && ACTIVE.includes(prev.info.status)) {
        log(`schedule ${s.def.name} in ${s.repo}: its last run (${prev.info.id}) is still at work; skipped`)
        state[s.key] = { ...st!, last: now }
        continue
      }
      let id: string
      let kind: "session" | "pipeline"
      if (s.def.pipeline) {
        const def = resolvePipeline(s.def.pipeline, loadRepoConfig(s.repo).pipelines ?? {})
        let rid = shortId()
        while (d.runtimes.has(rid)) rid = shortId()
        const run = await d.pipelines.start(def, String(s.def.task), s.repo, rid)
        id = (run as { id: string }).id
        kind = "pipeline"
      } else {
        const info = await createSession(d, {
          agent: s.def.agent as AgentKind | undefined,
          model: s.def.model,
          taskType: s.def.type,
          prompt: s.def.prompt,
          title: `${s.def.name} (scheduled)`,
          cwd: s.repo,
          worktree: true,
        } as CreateSessionParams)
        d.setMeta(d.runtimes.get(info.id)!, { schedule: s.def.name })
        id = info.id
        kind = "session"
      }
      state[s.key] = { seen: st?.seen ?? now, last: now, started: kind === "session" ? id : null }
      started.push({ name: s.def.name, repo: s.repo, id, kind })
      log(`schedule ${s.def.name} in ${s.repo}: started ${kind} ${id}`)
    }
    ensureDir(paths.home)
    writeFileSync(path.join(paths.home, "schedules.json"), JSON.stringify(state, null, 2))
  } finally {
    d.scheduling = false
  }
  return started
}
