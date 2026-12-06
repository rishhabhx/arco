/** Commands for projects: saved folders, setup, schedules, scripts and pipelines. */
import path from "node:path"
import { ArcoError } from "@arco/core/protocol"
import { isInside, sessionHome } from "@arco/core/coordination/projects"
import type { ProjectInfo, ProjectView, SessionInfo } from "@arco/core/types"
import { flagText, flagAgent, out, clockAt, ago, table, boxTable } from "./shared.ts"
import type { Ctx, CommandModule } from "./shared.ts"

/** arco schedules */
async function schedulesCommand({ c, rest, json }: Ctx): Promise<number> {
  if (rest[0] === "run") {
    if (!rest[1])
      throw new ArcoError("missing_argument", "Which schedule? arco schedules lists them.", "arco schedules")
    const r = await c.request("schedule.run", { name: rest[1], cwd: process.cwd() })
    out(
      json,
      r,
      () =>
        `${r.name} started: ${r.kind} ${r.id}${r.kind === "session" ? `\n  attach: arco attach ${r.id}` : `\n  follow: arco runs ${r.id}`}`,
    )
    return 0
  }
  const list: any[] = await c.request("schedule.list", { cwd: process.cwd() })
  out(json, { schedules: list }, () =>
    list.length
      ? boxTable(
          list.map((s) => [
            s.name,
            s.every,
            s.error ? `error: ${s.error}` : s.watched ? (s.next ? clockAt(s.next) : "-") : "not in a saved project",
            s.last ? `${ago(s.last)} ago` : "never",
            s.runs.slice(0, 60),
          ]),
          ["SCHEDULE", "EVERY", "NEXT", "LAST", "RUNS"],
        ) + "\nOnly saved projects' schedules run by themselves (arco project add). Now: arco schedules run <name>"
      : 'No schedules. Add one to arco.toml:\n[[schedules]]\nname = "deps"\nevery = "day 03:00"\nprompt = "Update the dependencies, run the tests, and open a pull request if they pass"',
  )
  return 0
}

/** arco scripts */
async function scriptsCommand({ c, flags, json }: Ctx): Promise<number> {
  const r = await c.request("script.list", { cwd: process.cwd(), id: flagText(flags, "session") })
  const names = Object.keys(r.scripts)
  out(json, r, () =>
    names.length
      ? `${boxTable(
          names.map((n) => [n, r.scripts[n] ?? ""]),
          ["SCRIPT", "RUNS"],
        )}\nRun one: arco script <name>  (dashboard: !)`
      : `No [scripts] in ${r.repo ? `${r.repo}/arco.toml` : "arco.toml"}. Add some:\n[scripts]\ndev = "bun run dev"\ntest = "bun test"`,
  )
  return 0
}

/** arco script */
async function scriptCommand({ c, rest, flags, json }: Ctx): Promise<number> {
  const name = rest[0]
  if (!name) throw new ArcoError("missing_argument", "Which script? arco scripts lists them.", "arco scripts")
  const s: SessionInfo = await c.request("script.run", {
    name,
    id: flagText(flags, "session"),
    cwd: process.cwd(),
    cols: process.stdout.columns,
    rows: process.stdout.rows,
  })
  out(json, { session: s }, () => `${s.id}  ${s.title}\n  attach: arco attach ${s.id}`)
  return 0
}

/** arco init */
async function initCommand({ c, flags, json }: Ctx): Promise<number> {
  const r = await c.request("project.init", {
    cwd: process.cwd(),
    write: Boolean(flags.write),
    agent: flagAgent(flags, "agent") ?? null,
    model: flagText(flags, "model") ?? null,
  })
  out(json, r, () =>
    [
      r.created.length ? `Created: ${r.created.join(", ")}` : "Everything was already here.",
      r.kept.length ? `Kept as it was: ${r.kept.join(", ")}` : "",
      ...r.notes.map((n: string) => `- ${n}`),
      r.session
        ? `An agent is writing AGENTS.md in ${r.session.id}: arco attach ${r.session.id}`
        : r.created.includes("AGENTS.md")
          ? "AGENTS.md is a first draft: arco init --write has an agent fill it in from the code."
          : "",
      "Next: arco skills suggest",
    ]
      .filter(Boolean)
      .join("\n"),
  )
  return 0
}

/** arco pipelines */
async function pipelinesCommand({ c, json }: Ctx): Promise<number> {
  const list: any[] = await c.request("pipeline.list", { cwd: process.cwd() })
  out(json, { pipelines: list }, () =>
    list
      .map((p) => {
        const steps = p.steps.map((s: any) =>
          s.review
            ? `${s.id}(review ${s.review})`
            : s.apply
              ? `${s.id}(apply ${s.apply}${s.when ? `, if ${s.when}` : ""})`
              : s.merge
                ? `${s.id}(merge ${s.merge}${s.when ? `, if ${s.when}` : ""})`
                : `${s.id}(${(s.agents ?? [s.agent ?? "default agent"]).join("+")})`,
        )
        return `${p.name.padEnd(12)} ${p.source.padEnd(10)} ${p.error ? `✗ ${p.error}` : steps.join(" → ")}${p.description ? `\n${"".padEnd(24)}${p.description}` : ""}`
      })
      .join("\n"),
  )
  return 0
}

/** arco run */
async function runCommand({ c, rest, json }: Ctx): Promise<number> {
  const [pipeline, ...words] = rest
  if (!pipeline || !words.length)
    throw new ArcoError("missing_argument", 'Usage: arco run <pipeline> "<task>"', "arco pipelines")
  const run = await c.request("run.start", { pipeline, task: words.join(" "), cwd: process.cwd() })
  out(
    json,
    { run },
    () =>
      `${run.id}  ${run.pipeline} started: ${run.steps.map((s: any) => `${s.id} ${s.status}`).join(", ")}\n  follow it: arco runs ${run.id}`,
  )
  return 0
}

/** arco runs */
async function runsCommand({ c, rest, json }: Ctx): Promise<number> {
  if (rest[0] === "stop") {
    if (!rest[1]) throw new ArcoError("missing_argument", "Which run?", "arco runs")
    const run = await c.request("run.stop", { id: rest[1] })
    out(json, { run }, () => `${run.id} ${run.status}`)
    return 0
  }
  if (rest[0]) {
    const run = await c.request("run.get", { id: rest[0] })
    const glyph: Record<string, string> = { pending: "·", running: "●", done: "✓", skipped: "–", failed: "✗" }
    out(json, { run }, () =>
      [
        `${run.id}  ${run.pipeline}  ${run.status}  ${ago(run.createdAt)} ago`,
        `task: ${run.task.split("\n")[0]}`,
        ...run.steps.map((s: any) => {
          const verdicts = Object.values(s.verdicts ?? {})
          return `  ${glyph[s.status] ?? "?"} ${s.id.padEnd(12)} ${s.status.padEnd(8)} ${s.sessions.join(" ")}${verdicts.length ? `  verdict ${verdicts.join(", ")}` : ""}${s.note ? `  (${s.note})` : ""}`
        }),
      ].join("\n"),
    )
    return 0
  }
  const runs: any[] = await c.request("run.list")
  out(json, { runs }, () =>
    runs.length
      ? table(
          runs.map((r) => [
            r.id,
            r.pipeline,
            r.status,
            r.steps.map((s: any) => `${s.id}:${s.status}`).join(" "),
            ago(r.createdAt),
            r.task.split("\n")[0].slice(0, 60),
          ]),
          ["RUN", "PIPELINE", "STATUS", "STEPS", "AGE", "TASK"],
        )
      : 'No pipeline runs yet. Start one: arco run review "fix the flaky test"',
  )
  return 0
}

/** arco project, arco projects */
async function projectCommand({ c, rest, flags, json, cmd }: Ctx): Promise<number> {
  const sub = cmd === "projects" ? "ls" : (rest[0] ?? "ls")
  const agentsIn = (p: ProjectView, sessions: SessionInfo[]) => {
    const mine = sessions.filter((s) => !s.done && isInside(p.path, sessionHome(s)))
    const n = (f: (s: SessionInfo) => boolean) => mine.filter(f).length
    const parts = [
      [n((s) => s.status === "working" || s.status === "starting"), "working"],
      [n((s) => s.status === "waiting" && Boolean(s.attention)), "need you"],
      [n((s) => s.status === "waiting" && !s.attention), "waiting"],
    ] as const
    return (
      parts
        .filter(([k]) => k)
        .map(([k, label]) => `${k} ${label}`)
        .join(" · ") || "-"
    )
  }
  const repoCount = (p: ProjectView) =>
    p.exists ? `${p.repos.length} repo${p.repos.length === 1 ? "" : "s"}` : "folder missing"
  if (sub === "ls" || sub === "list") {
    const [projects, sessions]: [ProjectView[], SessionInfo[]] = await Promise.all([
      c.request("project.list"),
      c.request("session.list"),
    ])
    out(json, { projects }, () =>
      projects.length
        ? table(
            projects.map((p) => [p.name, repoCount(p), agentsIn(p, sessions), p.path]),
            ["PROJECT", "REPOS", "AGENTS", "PATH"],
          )
        : "No projects yet. Save one: arco project add <folder> [--name <name>]",
    )
    return 0
  }
  if (sub === "add") {
    const dir = path.resolve(rest[1] ?? process.cwd())
    const r: { project: ProjectView; added: boolean } = await c.request("project.add", {
      path: dir,
      name: typeof flags.name === "string" ? flags.name : undefined,
    })
    out(json, r, () =>
      r.added
        ? `Saved ${r.project.name}: ${r.project.path} (${repoCount(r.project)})`
        : `Already saved as ${r.project.name}`,
    )
    return 0
  }
  if (sub === "rename") {
    const [ref, ...name] = rest.slice(1)
    if (!ref || !name.length)
      throw new ArcoError("missing_argument", "Usage: arco project rename <project> <new name>", "arco project ls")
    const p: ProjectView = await c.request("project.rename", { id: ref, name: name.join(" ") })
    out(json, { project: p }, () => `Renamed to ${p.name}`)
    return 0
  }
  if (sub === "rm" || sub === "remove") {
    if (!rest[1]) throw new ArcoError("missing_argument", "Which project?", "arco project ls")
    const r: { removed: ProjectInfo } = await c.request("project.remove", { id: rest[1] })
    out(json, r, () => `Removed ${r.removed.name} from arco's projects (its folder and agents are untouched)`)
    return 0
  }
  if (sub === "show") {
    if (!rest[1]) throw new ArcoError("missing_argument", "Which project?", "arco project ls")
    const [projects, sessions]: [ProjectView[], SessionInfo[]] = await Promise.all([
      c.request("project.list"),
      c.request("session.list"),
    ])
    const p = projects.find((x) => x.id === rest[1] || x.name.toLowerCase() === rest[1]!.toLowerCase())
    if (!p) throw new ArcoError("not_found", `No project ${rest[1]}.`, "arco project ls")
    const mine = sessions.filter((s) => isInside(p.path, sessionHome(s)))
    out(json, { project: p, sessions: mine }, () =>
      [
        `${p.name}  ${p.path}${p.exists ? "" : "  (folder missing)"}`,
        p.repos.length
          ? table(
              p.repos.map((r) => [r.rel === "." ? `. (${p.name})` : r.rel, r.branch ?? "-"]),
              ["REPO", "BRANCH"],
            )
          : "No git repositories in it.",
        `Agents: ${agentsIn(p, sessions)}${mine.length ? `  (arco ls lists them)` : ""}`,
      ].join("\n"),
    )
    return 0
  }
  throw new ArcoError("unknown_command", `Unknown command arco project ${sub}.`, "arco --help")
}

export const commands: CommandModule["commands"] = {
  schedules: schedulesCommand,
  scripts: scriptsCommand,
  script: scriptCommand,
  init: initCommand,
  pipelines: pipelinesCommand,
  run: runCommand,
  runs: runsCommand,
  project: projectCommand,
  projects: projectCommand,
}
export const offline: CommandModule["offline"] = {}
