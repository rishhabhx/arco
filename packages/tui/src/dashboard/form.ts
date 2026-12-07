/**
 * the new-session form (n): the task type, the agent and the others given the same task, model,
 * effort, where it works, the account, a worktree or not, a title and the prompt. the type's
 * profile picks agent, model and effort; each stays changeable.
 */
import { createMemo } from "solid-js"
import { createStore } from "solid-js/store"
import {
  EFFORT_AGENTS,
  listModels,
  loadSettings,
  resolveTask,
  samePath,
  sessionHome,
  type AgentKind,
  type AgentModels,
  type SessionInfo,
  type TaskType,
} from "@arco/core"
import { FORM_INNER_W } from "./shared.ts"
import type { Screen } from "./screen.ts"
import type { Sessions } from "./sessions.ts"
import type { Layout } from "./layout.ts"

/** the form's rows, in the order tab goes through them. */
export const FIELDS = ["type", "agent", "model", "effort", "repo", "account", "worktree", "title", "prompt"] as const

export const field = (f: (typeof FIELDS)[number]) => FIELDS.indexOf(f)

export function createForm(screen: Screen, sessions: Sessions, layout: Layout) {
  const { props, client, setDialog, setView, flash, run } = screen
  const { state, selected, setSelectedId, upsert, refreshAccounts } = sessions
  const { pane } = layout
  const [form, setForm] = createStore({
    field: 0,
    type: "general" as TaskType,
    agent: "claude" as AgentKind,
    /** "default": the agent's own. */
    model: "default",
    effort: "default",
    target: 0,
    account: "default",
    worktree: true,
    title: "",
    prompt: "",
    /** other agents to give the same task, each in its own worktree (space on the agent row). */
    also: [] as AgentKind[],
    /** repos one task works across, a worktree of each on one branch (space on the repo row): their folders. */
    across: [] as string[],
  })
  // models and effort levels each agent takes, found once (they come from the agents themselves).
  const [models, setModels] = createStore<Partial<Record<AgentKind, AgentModels>>>({})
  const loadModels = (agent: AgentKind) => {
    if (!models[agent]) void listModels(agent).then((m) => setModels(agent, m))
  }
  const modelChoices = createMemo(() => {
    const listed = (models[form.agent]?.models ?? []).map((m) => m.id)
    return ["default", ...listed, ...(form.model !== "default" && !listed.includes(form.model) ? [form.model] : [])]
  })
  /** a model whose name carries its effort (Antigravity's gemini-…-low) takes none on top. */
  const modelSetsEffort = createMemo(
    () => models[form.agent]?.models.find((x) => x.id === form.model)?.efforts?.length === 0,
  )
  const effortChoices = createMemo(() => {
    if (!EFFORT_AGENTS.includes(form.agent) || modelSetsEffort()) return []
    const m = models[form.agent]
    const levels = m?.models.find((x) => x.id === form.model)?.efforts ?? m?.efforts ?? []
    return ["default", ...levels, ...(form.effort !== "default" && !levels.includes(form.effort) ? [form.effort] : [])]
  })
  /** "2 of 5" after the model, or that the list is still loading. */
  const modelCount = createMemo(() =>
    models[form.agent]
      ? `  ${modelChoices().indexOf(form.model) + 1} of ${modelChoices().length}`
      : "  finding models…",
  )
  /** the model's own name when the agent lists one that differs from its id, and only if it fits the row. */
  const modelLabel = createMemo(() => {
    const m = models[form.agent]?.models.find((x) => x.id === form.model)
    if (!m || m.label === m.id) return ""
    const used = 12 + 2 + m.id.length + 2 + modelCount().length
    return used + 2 + m.label.length <= FORM_INNER_W ? `  ${m.label}` : ""
  })
  /** the type's profile picks agent, model and effort; each stays changeable. */
  const applyType = (type: TaskType, agent?: AgentKind) => {
    const r = resolveTask(type, { agent })
    setForm({
      type,
      agent: r.agent,
      model: r.model ?? "default",
      effort: r.effort ?? "default",
      account: r.account ?? defaultLabel(r.agent),
    })
    loadModels(r.agent)
  }
  const accountsFor = (agent: AgentKind) =>
    agent === "shell" ? [] : state.accounts.filter((a) => a.provider === agent)
  const defaultLabel = (agent: AgentKind) => accountsFor(agent).find((a) => a.isDefault)?.label ?? "default"
  /** the provider's accounts by label, its default first; auto (the least busy) when there are several. */
  const accountChoices = createMemo(() => {
    const list = accountsFor(form.agent)
    const labels = [...list.filter((a) => a.isDefault), ...list.filter((a) => !a.isDefault)].map((a) => a.label)
    if (form.account && form.account !== "auto" && !labels.includes(form.account)) labels.push(form.account)
    return list.length > 1 ? [...labels, "auto"] : labels.length ? labels : ["default"]
  })
  const formAccount = () => accountsFor(form.agent).find((a) => a.label === form.account)
  /**
   * where a new agent can work: each repo of the project (in its own worktree, or its checkout),
   * and the whole project folder for work across repos. several repos can't share one worktree,
   * so that one runs in the folder itself.
   */
  const targets = createMemo(() => {
    const list = props.project.repos.map((r) => ({
      label: r.rel === "." ? props.project.name : r.rel.replaceAll("\\", "/"),
      path: r.path,
      repo: true,
    }))
    if (!list.some((t) => samePath(t.path, props.project.path)) || list.length > 1) {
      list.push({ label: "whole project", path: props.project.path, repo: false })
    }
    return list
  })
  const target = () => targets()[Math.min(form.target, targets().length - 1)]!
  /** several repos picked: one task across them, in a folder of its own in the project with a worktree of each. */
  const across = () => (form.across.length > 1 ? form.across : null)
  /** space on the repo row: the repo shown joins the task's repos, or leaves them. */
  const toggleAcross = () => {
    const t = target()
    if (!t.repo || samePath(t.path, props.project.path)) return
    const rel = props.project.repos.find((r) => samePath(r.path, t.path))?.rel.replaceAll("\\", "/")
    if (!rel) return
    setForm("across", (l) => (l.includes(rel) ? l.filter((x) => x !== rel) : [...l, rel]))
  }
  const openDialog = () => {
    void refreshAccounts()
    // where the selected session works (its repo, or the whole project) when it is the project's,
    // else the first repo. repos come first, so a root that is itself a repo picks the repo.
    const home = selected() ? sessionHome(selected()!) : null
    const i = home ? targets().findIndex((t) => samePath(t.path, home)) : -1
    setForm({ field: field("prompt"), target: Math.max(0, i), worktree: true, title: "", prompt: "", across: [] })
    applyType(loadSettings().defaultType)
    setDialog(true)
  }
  const submitDialog = () =>
    run("new session", async () => {
      const s: SessionInfo = await client.request("session.create", {
        agent: form.agent,
        taskType: form.type,
        model: form.model === "default" ? undefined : form.model,
        effort: form.effort === "default" || !effortChoices().length ? undefined : form.effort,
        title: form.title || undefined,
        prompt: form.prompt || undefined,
        accountId: form.agent === "shell" ? null : form.account === "auto" ? "auto" : `${form.agent}:${form.account}`,
        ...(across()
          ? { cwd: props.project.path, repos: across()!, worktree: true }
          : { cwd: target().path, worktree: target().repo && form.worktree }),
        cols: pane().cols,
        rows: pane().rows,
      })
      // the same task for each agent also chosen, with its own defaults, in its own worktree.
      const more = form.also.filter((x) => x !== form.agent && x !== "shell")
      const started = [s.id]
      for (const a of more) {
        const o: SessionInfo = await client.request("session.create", {
          agent: a,
          taskType: form.type,
          title: `${form.title || form.prompt.split("\n")[0]!.slice(0, 60) || "task"} (${a})`,
          prompt: form.prompt || undefined,
          ...(across() ? { cwd: props.project.path, repos: across()! } : { cwd: target().path }),
          worktree: true,
          cols: pane().cols,
          rows: pane().rows,
        })
        upsert(o)
        started.push(o.id)
      }
      setForm({ also: [], across: [] })
      setDialog(false)
      upsert(s)
      setSelectedId(s.id)
      setView("terminal")
      flash(
        more.length
          ? `Started ${started.join(", ")}: the same task, each in its own worktree`
          : `Started ${s.id} in ${s.branch ?? s.worktreePath}`,
      )
    })
  return {
    form,
    setForm,
    modelChoices,
    modelSetsEffort,
    effortChoices,
    modelCount,
    modelLabel,
    applyType,
    accountChoices,
    formAccount,
    targets,
    target,
    across,
    toggleAcross,
    openDialog,
    submitDialog,
  }
}

export type Form = ReturnType<typeof createForm>
