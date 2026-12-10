/** the daemon's requests about projects, their repositories, scripts and schedules. */
import path from "node:path"
import { existsSync, statSync } from "node:fs"
import type { Daemon } from "../../daemon.ts"
import { type Handler, log, shortId, isInsidePath } from "../shared.ts"
import { ArcoError } from "../../protocol.ts"
import * as G from "../../git/git.ts"
import { initProject } from "../../skills/projectsetup.ts"
import { loadRepoConfig } from "../../platform/config.ts"
import { dueAfter, parseEvery } from "../../coordination/schedules.ts"
import { samePath, uniqueName } from "../../coordination/projects.ts"
import type { AgentKind, CreateSessionParams, ProjectInfo, SessionInfo } from "../../types.ts"
import { runSchedules, scheduleState, schedulesIn } from "../schedules.ts"
import { repoInfo } from "../watching.ts"
import { createSession } from "../processes.ts"
import { findProject, projectView } from "../projects.ts"
import { getIssue, type IssueRow, issuePrompt, listIssues } from "../issues.ts"

export function projectsHandlers(d: Daemon) {
  return {
    // a project's GitHub issues, through gh in its folder; one in full, with what an agent would be asked.
    "issues.list": (
      _c,
      p: { cwd: string; state?: "open" | "closed" | "all"; search?: string; limit?: number },
    ): Promise<IssueRow[]> => listIssues(String(p.cwd ?? "."), p),
    "issue.get": async (_c, p: { cwd: string; number: number }) => {
      const issue = await getIssue(String(p.cwd ?? "."), Number(p.number))
      return { ...issue, prompt: issuePrompt(issue) }
    },
    // schedules in the saved projects' repositories (or the folder's), with when each is next due.
    "schedule.list": async (_c, p: { cwd?: string }) => {
      const repo = p?.cwd ? await G.mainRepoRoot(path.resolve(String(p.cwd))) : null
      const state = scheduleState()
      const listed = schedulesIn(d, repo ? [...new Set([repo, ...schedulesIn(d).map((s) => s.repo)])] : undefined)
      return listed.map((s) => {
        const st = state[s.key]
        const every = s.error ? null : parseEvery(s.def.every)
        return {
          repo: s.repo,
          name: s.def.name,
          every: s.def.every,
          runs: s.def.pipeline ? `pipeline ${s.def.pipeline}: ${s.def.task}` : String(s.def.prompt ?? ""),
          last: st?.last ?? null,
          next: every ? dueAfter(every, st?.last ?? st?.seen ?? Date.now()) : null,
          watched: d.store.listProjects().some((pr) => isInsidePath(s.repo, pr.path)),
          error: s.error,
        }
      })
    },
    // one schedule now, by name, in the folder's repository.
    "schedule.run": async (_c, p: { name: string; cwd?: string }) => {
      const repo = await G.mainRepoRoot(path.resolve(String(p.cwd ?? ".")))
      if (!repo) throw new ArcoError("not_a_repo", "Schedules live in a repository's arco.toml.")
      const [started] = await runSchedules(d, { repo, name: String(p.name ?? "") })
      if (!started) throw new ArcoError("not_found", `No schedule ${p.name} in ${repo}/arco.toml.`, "arco schedules")
      return started
    },
    // a project's scripts ([scripts] in arco.toml), for a folder or a session's worktree.
    "script.list": async (_c, p: { cwd?: string; id?: string }) => {
      const where = p.id ? d.infoOf(p.id).worktreePath : path.resolve(String(p.cwd ?? "."))
      const root = (await G.worktreeRoot(where)) ?? (await G.mainRepoRoot(where))
      return { scripts: loadRepoConfig(root).scripts ?? {}, repo: root }
    },
    // runs one in a shell session, in that session's worktree (nested under it) or the folder's repository.
    "script.run": async (_c, p: { name?: string; id?: string; cwd?: string; cols?: number; rows?: number }) => {
      const parent = p.id ? d.rt(p.id) : null
      const where = parent ? parent.info.worktreePath : path.resolve(String(p.cwd ?? "."))
      const root = (await G.worktreeRoot(where)) ?? (await G.mainRepoRoot(where))
      const scripts = loadRepoConfig(root).scripts ?? {}
      const name = String(p.name ?? "")
      const cmd = scripts[name]
      if (typeof cmd !== "string" || !cmd.trim()) {
        const known = Object.keys(scripts)
        throw new ArcoError(
          "not_found",
          known.length
            ? `No script ${name}; arco.toml has ${known.join(", ")}.`
            : "This project's arco.toml has no [scripts].",
          known.length ? `arco script ${known[0]}` : undefined,
        )
      }
      // the user's own command, run as a terminal would: the shell reads it.
      const shell =
        process.platform === "win32"
          ? [Bun.which("pwsh") ?? "powershell.exe", "-NoLogo", "-NoProfile", "-Command", cmd]
          : [process.env.SHELL || "/bin/sh", "-lc", cmd]
      return createSession(
        d,
        {
          agent: "shell",
          cwd: where,
          worktree: false,
          title: `${name}: ${cmd}`.slice(0, 80),
          parentId: parent?.info.id,
          cols: p.cols,
          rows: p.rows,
        } as CreateSessionParams,
        { argv: shell, meta: { script: name } },
      )
    },
    "project.list": () => d.store.listProjects().map((p) => projectView(d, p)),
    "project.add": (_c, p: { path: string; name?: string }) => {
      if (!p.path) throw new ArcoError("missing_argument", "Which folder? Pass its path.")
      const dir = path.resolve(String(p.path))
      if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new ArcoError("not_found", `No folder at ${dir}.`)
      const all = d.store.listProjects()
      const same = all.find((x) => samePath(x.path, dir))
      if (same) return { project: projectView(d, same), added: false }
      const wanted = typeof p.name === "string" && p.name.trim() ? p.name.trim() : null
      if (wanted && all.some((x) => x.name.toLowerCase() === wanted.toLowerCase())) {
        throw new ArcoError("name_taken", `A project is already called ${wanted}.`, "arco project ls")
      }
      let id = shortId()
      while (all.some((x) => x.id === id)) id = shortId()
      const project: ProjectInfo = {
        id,
        name:
          wanted ??
          uniqueName(
            path.basename(dir) || dir,
            all.map((x) => x.name),
          ),
        path: dir,
        createdAt: Date.now(),
        openedAt: null,
      }
      d.store.insertProject(project)
      log(`project ${project.id} saved: ${project.name} ${project.path}`)
      return { project: projectView(d, project), added: true }
    },
    "project.rename": (_c, p: { id: string; name: string }) => {
      const project = findProject(d, p.id)
      const name = String(p.name ?? "").trim()
      if (!name) throw new ArcoError("missing_argument", "What should it be called?")
      if (d.store.listProjects().some((x) => x.id !== project.id && x.name.toLowerCase() === name.toLowerCase())) {
        throw new ArcoError("name_taken", `A project is already called ${name}.`, "arco project ls")
      }
      d.store.updateProject(project.id, { name })
      return projectView(d, { ...project, name })
    },
    "project.remove": (_c, p: { id: string }) => {
      const project = findProject(d, p.id)
      d.store.deleteProject(project.id)
      d.repoScans.delete(project.path)
      return { removed: project }
    },
    // opened in the dashboard: remembered, so the projects list starts with the recent ones.
    "project.open": (_c, p: { id: string }) => {
      const project = findProject(d, p.id)
      const openedAt = Date.now()
      d.store.updateProject(project.id, { openedAt })
      return projectView(d, { ...project, openedAt })
    },
    // an agent-ready layout for the repository (projectsetup.ts); with write, an agent fills in AGENTS.md.
    "project.init": async (
      _c,
      p: { cwd: string; write?: boolean; agent?: AgentKind | null; model?: string | null },
    ) => {
      const root = p?.cwd ? await G.worktreeRoot(p.cwd).catch(() => null) : null
      if (!root) throw new ArcoError("not_in_project", `${p?.cwd ?? "Here"} isn't in a git repository.`, "git init")
      const r = initProject(root)
      let session: SessionInfo | null = null
      if (p?.write) {
        const prompt = [
          "Write this repository's AGENTS.md: the instructions coding agents need to work here.",
          'Read the code, its manifests and scripts, then replace each part marked "not written yet" with what you find:',
          "- what the project is and does, in a few lines",
          "- the exact commands to install, build, test, lint and run it",
          "- the layout: what each top-level folder holds",
          "- conventions: code style, patterns to follow, things to avoid, anything surprising",
          "Keep it concrete and short (well under 200 lines); keep the Skills section. Change only AGENTS.md.",
        ].join("\n")
        session = await createSession(d, {
          agent: p.agent || undefined,
          model: p.model || undefined,
          cwd: root,
          worktree: false,
          title: "write AGENTS.md",
          prompt,
        })
      }
      return { ...r, session }
    },
    "repo.info": async (_c, p: { cwd: string }) => {
      const r = await repoInfo(d, path.resolve(String(p.cwd ?? ".")))
      return { repoPath: r.repoPath, root: r.root, branch: r.branch, baseRef: r.baseRef }
    },
  } satisfies Record<string, Handler>
}
