/** the daemon's requests about work agents hand each other: sub-agents, pipelines and their runs. */
import path from "node:path"
import type { Daemon } from "../../daemon.ts"
import { type Handler, shortId } from "../shared.ts"
import { ArcoError } from "../../protocol.ts"
import * as G from "../../git/git.ts"
import { loadRepoConfig } from "../../platform/config.ts"
import { BUILTIN_PIPELINES, resolvePipeline } from "../../coordination/pipeline.ts"
import { childView } from "../../coordination/subagents.ts"
import {
  childOf,
  children,
  messageSubagent,
  pullSubagent,
  startSubagents,
  subagentReport,
  waitSubagents,
} from "../subagents.ts"

export function workHandlers(d: Daemon) {
  return {
    "subagent.start": (_c, p: Parameters<typeof startSubagents>[1]) => startSubagents(d, p),
    "subagent.wait": (conn, p: Parameters<typeof waitSubagents>[2]) => waitSubagents(d, conn, p),
    "subagent.result": (_c, p: { id: string; parentId?: string }) =>
      subagentReport(d, childOf(d, p.parentId, p.id), true),
    "subagent.message": (_c, p: Parameters<typeof messageSubagent>[1]) => messageSubagent(d, p),
    "subagent.pull": (_c, p: Parameters<typeof pullSubagent>[1]) => pullSubagent(d, p),
    "subagent.list": (_c, p: { parentId: string }) =>
      children(d, d.rt(String(p.parentId ?? "")).info.id).map((r) => childView(r.info)),
    "subagent.stop": (_c, p: { id: string; parentId?: string }) => {
      const rt = childOf(d, p.parentId, p.id)
      rt.stopRequested = true
      rt.pty?.kill(false)
      if (!rt.pty) d.patch(rt, { status: "stopped" })
      return childView(rt.info)
    },
    "pipeline.list": async (_c, p: { cwd?: string }) => {
      const repoPath = await G.mainRepoRoot(path.resolve(String(p?.cwd ?? ".")))
      const configured = loadRepoConfig(repoPath).pipelines ?? {}
      const out: {
        name: string
        description: string | null
        source: string
        steps: unknown[]
        error: string | null
      }[] = []
      for (const name of Object.keys(configured)) {
        try {
          const def = resolvePipeline(name, configured)
          out.push({ name, description: def.description, source: "arco.toml", steps: def.steps, error: null })
        } catch (e) {
          out.push({
            name,
            description: configured[name]?.description ?? null,
            source: "arco.toml",
            steps: configured[name]?.steps ?? [],
            error: (e as Error).message,
          })
        }
      }
      for (const b of BUILTIN_PIPELINES)
        if (!configured[b.name])
          out.push({ name: b.name, description: b.description, source: "built in", steps: b.steps, error: null })
      return out
    },
    "run.start": async (_c, p: { pipeline: string; task: string; cwd?: string }) => {
      const cwd = path.resolve(String(p.cwd ?? "."))
      const repoPath = await G.mainRepoRoot(cwd)
      if (!repoPath)
        throw new ArcoError(
          "not_a_repo",
          `${cwd} is not inside a git repository; pipeline steps run in worktrees.`,
          "git init",
        )
      const task = String(p.task ?? "").trim()
      if (!task) throw new ArcoError("missing_argument", "What should the pipeline do? Pass a task.")
      const def = resolvePipeline(String(p.pipeline), loadRepoConfig(repoPath).pipelines ?? {})
      let id = shortId()
      while (d.runtimes.has(id)) id = shortId()
      return d.pipelines.start(def, task, cwd, id)
    },
    "run.list": () => d.pipelines.list(),
    "run.get": (_c, p: { id: string }) => d.pipelines.get(String(p.id)),
    "run.stop": (_c, p: { id: string }) => d.pipelines.stop(String(p.id)),
  } satisfies Record<string, Handler>
}
