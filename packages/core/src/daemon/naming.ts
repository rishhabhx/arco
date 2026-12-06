/** a new task's title and branch from a cheap model, when naming is on. */
import type { Daemon } from "../daemon.ts"
import type { Runtime } from "./shared.ts"
import * as G from "../git/git.ts"
import { loadRepoConfig } from "../platform/config.ts"
import { nameTask } from "../coordination/naming.ts"
import type { SessionInfo } from "../types.ts"

/**
 * its title and branch from a cheap model ([naming] auto), in the background: the branch is
 * renamed only while it has no commits of its own, and never onto one that exists.
 */
export async function autoName(d: Daemon, rt: Runtime) {
  const cfg = d.config().naming
  const asked = rt.info
  const r = await nameTask(asked.prompt ?? "", {
    agent: cfg.agent,
    model: cfg.model,
    instructions: loadRepoConfig(asked.repoPath).naming?.instructions ?? null,
    cwd: asked.worktreePath,
  })
  if (!r || !d.runtimes.has(asked.id)) return
  // renamed by the user while the model was answering: theirs stays.
  const i = rt.info
  const p: Partial<SessionInfo> = {}
  if (i.title === asked.title) p.title = r.title
  if (i.branch && i.branch === asked.branch && i.repoPath && typeof i.meta.startCommit === "string") {
    const head = (await G.git(["rev-parse", "HEAD"], { cwd: i.worktreePath, allowFail: true })).stdout.trim()
    const taken = async (n: string) =>
      (await G.git(["rev-parse", "--verify", "--quiet", `refs/heads/${n}`], { cwd: i.repoPath!, allowFail: true }))
        .code === 0
    let name = r.branch
    if (await taken(name)) name = `${name}-${i.id}`
    const valid = (await G.git(["check-ref-format", "--branch", name], { cwd: i.repoPath, allowFail: true })).code === 0
    if (head === i.meta.startCommit && valid && !(await taken(name))) {
      const mv = await G.git(["branch", "-m", i.branch, name], { cwd: i.worktreePath, allowFail: true })
      if (mv.code === 0) p.branch = name
    }
  }
  if (Object.keys(p).length) d.patch(rt, p, "named")
}
