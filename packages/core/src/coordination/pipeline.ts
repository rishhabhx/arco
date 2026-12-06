/**
 * pipelines: steps that run agents in order, defined in arco.toml.
 *
 *   [[pipelines.ship.steps]]
 *   id = "build"                       # a task step: agents work on the prompt in their own worktrees
 *   agents = ["claude", "codex"]       # fan out (or agent = "claude"); model = "...", prompt = "{task}"
 *
 *   [[pipelines.ship.steps]]
 *   id = "review"
 *   review = "build"                   # each session of "build" is reviewed by another agent
 *
 *   [[pipelines.ship.steps]]
 *   id = "fix"
 *   apply = "review"                   # findings go back to their authors...
 *   when = "changes_requested"         # ...only when a reviewer asked for changes
 *
 *   [[pipelines.ship.steps]]
 *   id = "land"
 *   merge = "build"                    # merge each session of "build" into its base
 *   needs = ["fix"]
 *   when = "approve"
 *
 * a task step finishes when each of its agents ends its first turn; a review step when every review
 * is written; an apply step when every author has answered. steps whose `when` doesn't match the
 * verdicts of the reviews they depend on are skipped; steps after a failure are skipped too. nothing
 * here marks a session done: that stays the user's call.
 */
import path from "node:path"
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { ArcoError } from "../protocol.ts"
import { paths } from "../platform/paths.ts"
import type { MergeStrategy } from "../git/merge.ts"
import type { AgentKind, SessionInfo } from "../types.ts"

export interface StepDef {
  id: string
  /** task step: the prompt; {task} is the run's task. */
  prompt?: string
  agent?: AgentKind | "auto"
  agents?: AgentKind[]
  model?: string
  account?: string
  /** review step: the task step whose sessions are reviewed. */
  review?: string
  /** apply step: the review step whose findings go back to the authors. */
  apply?: string
  /** merge step: the task step whose sessions are merged into their base. */
  merge?: string
  strategy?: MergeStrategy
  needs?: string[]
  when?: "approve" | "changes_requested" | "always"
  /** task steps: "acp" runs the agent over the Agent Client Protocol (no agent TUI). */
  transport?: "tui" | "acp"
  /** ACP task steps: approve permission requests automatically, or ask in the terminal. */
  approve?: "ask" | "auto"
}

export interface PipelineDef {
  name: string
  description: string | null
  steps: StepDef[]
}

export type StepStatus = "pending" | "running" | "done" | "skipped" | "failed"

export interface StepState {
  id: string
  status: StepStatus
  sessions: string[]
  /** review steps: verdict per review session. */
  verdicts: Record<string, "approve" | "changes_requested" | "unknown">
  /** apply steps: authors still answering their reviews, with when the review was sent. */
  waiting: Record<string, number>
  /** task steps: sessions that finished their first turn. */
  finished: string[]
  note: string | null
  startedAt: number | null
  endedAt: number | null
}

export interface PipelineRun {
  id: string
  pipeline: string
  task: string
  cwd: string
  status: "running" | "done" | "failed" | "stopped" | "interrupted"
  defs: StepDef[]
  steps: StepState[]
  createdAt: number
  updatedAt: number
}

/** used when a repository defines no pipeline of that name. */
export const BUILTIN_PIPELINES: PipelineDef[] = [
  {
    name: "review",
    description: "one agent builds, another reviews, findings go back to the author",
    steps: [
      { id: "build", prompt: "{task}" },
      { id: "review", review: "build", agent: "auto" },
      { id: "fix", apply: "review", when: "changes_requested" },
    ],
  },
  {
    name: "compare",
    description: "Claude Code and Codex each build it in their own worktree, then review each other",
    steps: [
      { id: "build", prompt: "{task}", agents: ["claude", "codex"] },
      { id: "review", review: "build", agent: "auto" },
    ],
  },
]

function kindOf(d: StepDef): "task" | "review" | "apply" | "merge" {
  const kinds = [d.review ? "review" : null, d.apply ? "apply" : null, d.merge ? "merge" : null].filter(Boolean) as (
    | "review"
    | "apply"
    | "merge"
  )[]
  if (kinds.length > 1)
    throw new ArcoError("invalid_pipeline", `Step ${d.id} can only do one of review, apply and merge.`)
  return kinds[0] ?? "task"
}

/** everything a step waits for: its explicit needs plus the step it reviews, applies or merges. */
export function needsOf(d: StepDef): string[] {
  return [...new Set([...(d.needs ?? []), d.review, d.apply, d.merge].filter(Boolean) as string[])]
}

/** check a pipeline before running anything, so a typo can't strand a half-started run. */
export function validatePipeline(p: PipelineDef): PipelineDef {
  const seen = new Map<string, StepDef>()
  if (!Array.isArray(p.steps) || !p.steps.length)
    throw new ArcoError("invalid_pipeline", `Pipeline ${p.name} has no steps.`)
  for (const d of p.steps) {
    if (!d || typeof d.id !== "string" || !d.id)
      throw new ArcoError("invalid_pipeline", `Every step of ${p.name} needs an id.`)
    if (seen.has(d.id)) throw new ArcoError("invalid_pipeline", `Pipeline ${p.name} has two steps called ${d.id}.`)
    const kind = kindOf(d)
    for (const n of needsOf(d)) {
      if (!seen.has(n))
        throw new ArcoError(
          "invalid_pipeline",
          `Step ${d.id} depends on ${n}, which isn't an earlier step of ${p.name}.`,
        )
    }
    if (kind === "review" || kind === "merge") {
      const target = seen.get((d.review ?? d.merge)!)!
      if (kindOf(target) !== "task")
        throw new ArcoError("invalid_pipeline", `Step ${d.id} must point at a task step, not ${target.id}.`)
    }
    if (kind === "apply" && kindOf(seen.get(d.apply!)!) !== "review")
      throw new ArcoError("invalid_pipeline", `Step ${d.id} applies ${d.apply}, which isn't a review step.`)
    if (d.when && d.when !== "always") {
      if (!["approve", "changes_requested"].includes(d.when))
        throw new ArcoError("invalid_pipeline", `Step ${d.id}: when must be approve, changes_requested or always.`)
      if (!reviewDeps(d, seen).length)
        throw new ArcoError("invalid_pipeline", `Step ${d.id} has when = "${d.when}" but depends on no review step.`)
    }
    if (kind === "task" && d.agents && (!Array.isArray(d.agents) || !d.agents.length))
      throw new ArcoError("invalid_pipeline", `Step ${d.id}: agents must list at least one agent.`)
    seen.set(d.id, d)
  }
  return p
}

/** review steps a step's `when` looks at: reached through its needs, stopping at the first review on each path. */
function reviewDeps(d: StepDef, defs: Map<string, StepDef>): string[] {
  const out = new Set<string>()
  const visit = (id: string, seen: Set<string>) => {
    if (seen.has(id)) return
    seen.add(id)
    const s = defs.get(id)
    if (!s) return
    if (s.review) out.add(s.id)
    else for (const n of needsOf(s)) visit(n, seen)
  }
  for (const n of needsOf(d)) visit(n, new Set())
  return [...out]
}

export function resolvePipeline(
  name: string,
  configured: Record<string, { description?: string; steps?: StepDef[] }>,
): PipelineDef {
  const c = configured?.[name]
  if (c) return validatePipeline({ name, description: c.description ?? null, steps: c.steps ?? [] })
  const b = BUILTIN_PIPELINES.find((p) => p.name === name)
  if (b) return validatePipeline(b)
  const known = [...Object.keys(configured ?? {}), ...BUILTIN_PIPELINES.map((p) => p.name)]
  throw new ArcoError("not_found", `No pipeline ${name}. Known: ${[...new Set(known)].join(", ")}.`, "arco pipelines")
}

/** what the engine needs from the daemon. */
export interface PipelineHost {
  startTask(run: PipelineRun, step: StepDef, agent: AgentKind | null, prompt: string): Promise<SessionInfo>
  startReview(run: PipelineRun, step: StepDef, authorId: string): Promise<SessionInfo>
  applyReview(reviewId: string): Promise<void>
  merge(sessionId: string, strategy: MergeStrategy): Promise<{ status: string; target?: string; files?: string[] }>
  session(id: string): SessionInfo | null
  stopSession(id: string): void
  changed(run: PipelineRun): void
  log(msg: string): void
}

const runsDir = () => path.join(paths.home, "runs")

export class PipelineEngine {
  private runs = new Map<string, PipelineRun>()
  private busy = false
  private again = false

  constructor(private host: PipelineHost) {}

  /** runs from before a daemon restart: their agents were stopped, so they can't continue. */
  load() {
    if (!existsSync(runsDir())) return
    for (const f of readdirSync(runsDir()).filter((f) => f.endsWith(".json"))) {
      try {
        const run = JSON.parse(readFileSync(path.join(runsDir(), f), "utf8")) as PipelineRun
        if (run.status === "running") {
          run.status = "interrupted"
          for (const s of run.steps)
            if (s.status === "running" || s.status === "pending") s.note = "arco restarted before this step finished"
          this.save(run)
        }
        this.runs.set(run.id, run)
      } catch {}
    }
  }

  list(): PipelineRun[] {
    return [...this.runs.values()].sort((a, b) => b.createdAt - a.createdAt)
  }

  get(id: string): PipelineRun {
    const run = this.runs.get(id) ?? this.list().find((r) => r.id.startsWith(id))
    if (!run) throw new ArcoError("not_found", `No pipeline run ${id}.`, "arco runs")
    return run
  }

  async start(def: PipelineDef, task: string, cwd: string, id: string): Promise<PipelineRun> {
    const now = Date.now()
    const run: PipelineRun = {
      id,
      pipeline: def.name,
      task,
      cwd,
      status: "running",
      defs: def.steps,
      steps: def.steps.map((d) => ({
        id: d.id,
        status: "pending",
        sessions: [],
        verdicts: {},
        waiting: {},
        finished: [],
        note: null,
        startedAt: null,
        endedAt: null,
      })),
      createdAt: now,
      updatedAt: now,
    }
    this.runs.set(run.id, run)
    this.save(run)
    await this.advance()
    return run
  }

  stop(id: string): PipelineRun {
    const run = this.get(id)
    if (run.status !== "running") return run
    run.status = "stopped"
    for (const s of run.steps) {
      if (s.status === "running") for (const sid of s.sessions) this.host.stopSession(sid)
      if (s.status === "running" || s.status === "pending") this.end(s, "skipped", "the run was stopped")
    }
    this.save(run)
    return run
  }

  /** an agent ended a turn. */
  onTurnEnd(sessionId: string) {
    let any = false
    for (const { run, step, def } of this.liveSteps()) {
      let hit = false
      if (kindOf(def) === "task" && step.sessions.includes(sessionId) && !step.finished.includes(sessionId)) {
        step.finished.push(sessionId)
        hit = true
      }
      if (kindOf(def) === "apply" && sessionId in step.waiting && Date.now() > step.waiting[sessionId]!) {
        delete step.waiting[sessionId]
        hit = true
      }
      if (hit) this.touch(run)
      any ||= hit
    }
    if (any) void this.advance()
  }

  /** a review was written. */
  onReview(reviewId: string, verdict: "approve" | "changes_requested" | "unknown") {
    for (const { run, step } of this.liveSteps()) {
      if (!step.sessions.includes(reviewId) || reviewId in step.verdicts) continue
      step.verdicts[reviewId] = verdict
      this.touch(run)
      void this.advance()
    }
  }

  /** a session's process ended. before its step's work was in, that fails the step. */
  onExit(sessionId: string, status: string) {
    for (const { run, step, def } of this.liveSteps()) {
      const kind = kindOf(def)
      const pending =
        (kind === "task" && step.sessions.includes(sessionId) && !step.finished.includes(sessionId)) ||
        (kind === "review" && step.sessions.includes(sessionId) && !(sessionId in step.verdicts)) ||
        (kind === "apply" && sessionId in step.waiting)
      if (!pending) continue
      this.end(step, "failed", `session ${sessionId} ${status} before it finished`)
      this.touch(run)
      void this.advance()
    }
  }

  private *liveSteps() {
    for (const run of this.runs.values()) {
      if (run.status !== "running") continue
      for (const step of run.steps) {
        if (step.status !== "running") continue
        yield { run, step, def: run.defs.find((d) => d.id === step.id)! }
      }
    }
  }

  private touch(run: PipelineRun) {
    run.updatedAt = Date.now()
    this.save(run)
  }

  private end(step: StepState, status: StepStatus, note: string | null = null) {
    step.status = status
    step.note = note ?? step.note
    step.endedAt = Date.now()
  }

  private save(run: PipelineRun) {
    mkdirSync(runsDir(), { recursive: true })
    writeFileSync(path.join(runsDir(), `${run.id}.json`), JSON.stringify(run, null, 2))
    this.host.changed(run)
  }

  /** move every running run forward as far as it can go. re-entrant calls are folded into one more pass. */
  async advance(): Promise<void> {
    if (this.busy) {
      this.again = true
      return
    }
    this.busy = true
    try {
      do {
        this.again = false
        for (const run of [...this.runs.values()]) if (run.status === "running") await this.step(run)
      } while (this.again)
    } finally {
      this.busy = false
    }
  }

  private async step(run: PipelineRun) {
    const state = (id: string) => run.steps.find((s) => s.id === id)!
    const def = (id: string) => run.defs.find((d) => d.id === id)!
    let progressed = true
    while (progressed && run.status === "running") {
      progressed = false
      // finish running steps whose work is in.
      for (const s of run.steps) {
        if (s.status !== "running") continue
        const d = def(s.id)
        const kind = kindOf(d)
        const complete =
          (kind === "task" && s.finished.length === s.sessions.length) ||
          (kind === "review" && Object.keys(s.verdicts).length === s.sessions.length) ||
          (kind === "apply" && Object.keys(s.waiting).length === 0)
        if (complete) {
          this.end(s, "done")
          progressed = true
        }
      }
      // start (or skip) pending steps whose dependencies are settled.
      for (const s of run.steps) {
        if (s.status !== "pending") continue
        const d = def(s.id)
        const deps = needsOf(d).map(state)
        if (deps.some((x) => x.status === "pending" || x.status === "running")) continue
        progressed = true
        const blocked = deps.find(
          (x) => x.status === "failed" || (x.status === "skipped" && (d.review ?? d.apply ?? d.merge) === x.id),
        )
        if (blocked) {
          this.end(s, "skipped", `${blocked.id} ${blocked.status === "failed" ? "failed" : "was skipped"}`)
          continue
        }
        const verdict = this.verdictFor(run, d)
        if (d.when && d.when !== "always" && verdict !== d.when) {
          this.end(s, "skipped", `review verdict was ${verdict ?? "unknown"}`)
          continue
        }
        s.status = "running"
        s.startedAt = Date.now()
        try {
          await this.begin(run, s, d)
        } catch (e) {
          this.end(s, "failed", (e as Error).message)
        }
      }
      if (progressed) this.touch(run)
    }
    if (
      run.status === "running" &&
      run.steps.every((s) => s.status === "done" || s.status === "skipped" || s.status === "failed")
    ) {
      run.status = run.steps.some((s) => s.status === "failed") ? "failed" : "done"
      this.touch(run)
      this.host.log(`pipeline run ${run.id} ${run.status}`)
    }
  }

  /** changes_requested if any review this step depends on asked for changes, approve if all approved. */
  private verdictFor(run: PipelineRun, d: StepDef): "approve" | "changes_requested" | null {
    const defs = new Map(run.defs.map((x) => [x.id, x]))
    const verdicts = reviewDeps(d, defs).flatMap((id) => Object.values(run.steps.find((s) => s.id === id)!.verdicts))
    if (!verdicts.length) return null
    if (verdicts.includes("changes_requested")) return "changes_requested"
    return verdicts.every((v) => v === "approve") ? "approve" : null
  }

  private async begin(run: PipelineRun, s: StepState, d: StepDef) {
    const kind = kindOf(d)
    if (kind === "task") {
      const prompt = (d.prompt ?? "{task}").replaceAll("{task}", run.task)
      const agents: (AgentKind | null)[] = d.agents?.length
        ? d.agents
        : [d.agent && d.agent !== "auto" ? d.agent : null]
      for (const agent of agents) s.sessions.push((await this.host.startTask(run, d, agent, prompt)).id)
      return
    }
    if (kind === "review") {
      for (const author of run.steps.find((x) => x.id === d.review)!.sessions)
        s.sessions.push((await this.host.startReview(run, d, author)).id)
      return
    }
    if (kind === "apply") {
      const rv = run.steps.find((x) => x.id === d.apply)!
      for (const [reviewId, verdict] of Object.entries(rv.verdicts)) {
        if (verdict !== "changes_requested") continue
        const author = this.host.session(reviewId)?.parentId
        if (!author) continue
        s.waiting[author] = Date.now()
        s.sessions.push(author)
        await this.host.applyReview(reviewId)
      }
      if (!s.sessions.length) s.note = "no review asked for changes"
      return
    }
    // merge
    const results: string[] = []
    for (const id of run.steps.find((x) => x.id === d.merge)!.sessions) {
      const r = await this.host.merge(id, d.strategy ?? "merge")
      if (r.status === "conflict")
        throw new ArcoError("merge_conflict", `${id} conflicts with ${r.target} in ${(r.files ?? []).join(", ")}`)
      results.push(`${id} ${r.status === "merged" ? `merged into ${r.target}` : `already in ${r.target}`}`)
      s.sessions.push(id)
    }
    this.end(s, "done", results.join("; ") || null)
  }
}
