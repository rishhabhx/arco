/** the new-session form (n), over the dashboard; its keys are in keys.ts and its state in form.ts. */
import { For, Show } from "solid-js"
import { TASK_TYPES } from "@arco/core"
import { AGENT_COLOR, C } from "../ui/theme.ts"
import { whoIs } from "../ui/accounts.ts"
import { AGENTS, FORM_H, FORM_W } from "./shared.ts"
import { field } from "./form.ts"
import type { DashboardState } from "./state.ts"
import { handleKey } from "./keys.ts"
import { click, pressed } from "../ui/mouse.ts"

/** the project's repos (its folder itself, when it's one, isn't among them for a task across several). */
const repoCount = (d: DashboardState) => d.targets().filter((t) => t.repo).length

/** a repo's folder in the project, as a task across several names it. */
const repoRel = (d: DashboardState, p: string) =>
  d.props.project.repos.find((r) => r.path === p)?.rel.replaceAll("\\", "/") ?? ""

export function NewSession(p: { d: DashboardState }) {
  const { dims, form, setForm, modelCount, modelLabel, effortChoices, modelSetsEffort, accountChoices, formAccount } =
    p.d
  const { target, targets, across } = p.d
  const several = () => repoCount(p.d) > 1
  /** a click on a field's line focuses it; on the focused one, it steps to the next value (as → does). */
  const pick = (i: number) =>
    click(() => {
      if (form.field !== i) return setForm("field", i)
      if (i !== field("title") && i !== field("prompt")) handleKey(p.d, pressed("right"))
    })
  const label = (i: number, text: string) => (
    <span style={{ fg: form.field === i ? C.accent : C.dim }}>
      {(form.field === i ? "▸ " : "  ") + text.padEnd(10)}
    </span>
  )
  return (
    <box
      position="absolute"
      left={Math.max(2, Math.floor((dims().width - FORM_W) / 2))}
      top={Math.max(1, Math.floor((dims().height - FORM_H) / 2))}
      width={FORM_W}
      height={FORM_H}
      border
      borderStyle="rounded"
      borderColor={C.accent}
      title=" New agent session "
      backgroundColor={C.panelAlt}
      flexDirection="column"
      paddingLeft={1}
      paddingRight={1}
    >
      <text {...pick(field("type"))}>
        {label(field("type"), "type")}
        <span style={{ fg: form.field === field("type") ? C.accent : C.faint }}>◂ </span>
        <span
          style={{ fg: C.bg, bg: C.accent }}
        >{` ${TASK_TYPES.find((t) => t.id === form.type)?.label ?? form.type} `}</span>
        <span style={{ fg: form.field === field("type") ? C.accent : C.faint }}> ▸</span>
        <span style={{ fg: C.faint }}>
          {`  ${TASK_TYPES.find((t) => t.id === form.type)?.hint ?? ""}`.slice(0, 44)}
        </span>
      </text>
      <text {...pick(field("agent"))}>
        {label(field("agent"), "agent")}
        <For each={AGENTS}>
          {(a) => (
            <span
              style={{
                fg: form.agent === a ? C.bg : AGENT_COLOR[a],
                bg: form.agent === a ? AGENT_COLOR[a] : undefined,
              }}
            >{`${form.also.includes(a) ? "+" : " "}${a} `}</span>
          )}
        </For>
      </text>
      <text fg={C.faint}>
        {form.also.filter((x) => x !== form.agent).length
          ? `             also with ${form.also.filter((x) => x !== form.agent).join(", ")}, each in its own worktree (space on an agent adds or removes it)`
          : "             space: give the same task to this agent too, each in its own worktree"}
      </text>
      <text {...pick(field("model"))}>
        {label(field("model"), "model")}
        <Show when={form.agent !== "shell"} fallback={<span style={{ fg: C.faint }}>n/a</span>}>
          <span style={{ fg: form.field === field("model") ? C.accent : C.faint }}>◂ </span>
          <span style={{ fg: form.model === "default" ? C.dim : C.text }}>
            {form.model === "default" ? `${form.agent}'s default` : form.model}
          </span>
          <span style={{ fg: form.field === field("model") ? C.accent : C.faint }}> ▸</span>
          <span style={{ fg: C.faint }}>{modelCount()}</span>
          <span style={{ fg: C.dim }}>{modelLabel()}</span>
        </Show>
      </text>
      <text {...pick(field("effort"))}>
        {label(field("effort"), "effort")}
        <Show
          when={effortChoices().length}
          fallback={
            <span style={{ fg: C.faint }}>
              {form.agent === "opencode"
                ? "n/a: OpenCode takes it in the model (provider/model#variant)"
                : modelSetsEffort()
                  ? "n/a: this model sets its own effort"
                  : "n/a"}
            </span>
          }
        >
          <For each={effortChoices()}>
            {(e) => (
              <span
                style={{
                  fg: form.effort === e ? C.bg : C.text,
                  bg: form.effort === e ? C.accent : undefined,
                }}
              >{` ${e} `}</span>
            )}
          </For>
        </Show>
      </text>
      <text {...pick(field("repo"))}>
        {label(field("repo"), "repo")}
        <span style={{ fg: form.field === field("repo") ? C.accent : C.faint }}>◂ </span>
        <span style={{ fg: C.bg, bg: target().repo ? C.purple : C.yellow }}>{` ${target().label} `}</span>
        <span style={{ fg: form.field === field("repo") ? C.accent : C.faint }}> ▸</span>
        <span style={{ fg: C.faint }}>
          {targets().length > 1 ? `  ${Math.min(form.target, targets().length - 1) + 1} of ${targets().length}` : ""}
        </span>
        <span style={{ fg: C.accent }}>
          {target().repo && form.across.includes(repoRel(p.d, target().path)) ? "  + in the task" : ""}
        </span>
      </text>
      <text fg={C.faint}>
        {!several()
          ? ""
          : across()
            ? `             across ${across()!.join(" + ")}: a worktree of each, on one branch (space adds or removes)`
            : form.across.length
              ? `             with ${form.across[0]}: space on another repo to work across both`
              : "             space: work across several repos, a worktree of each on one branch"}
      </text>
      <text {...pick(field("account"))}>
        {label(field("account"), "account")}
        <Show when={form.agent !== "shell"} fallback={<span style={{ fg: C.faint }}>n/a</span>}>
          <For each={accountChoices()}>
            {(a) => (
              <span
                style={{
                  fg: form.account === a ? C.bg : C.text,
                  bg: form.account === a ? C.accent : undefined,
                }}
              >{` ${a} `}</span>
            )}
          </For>
          <span style={{ fg: whoIs(formAccount()?.status).known ? C.dim : C.faint }}>
            {form.account === "auto"
              ? "  the least busy"
              : formAccount()
                ? `  ${whoIs(formAccount()!.status).text}`
                : ""}
          </span>
        </Show>
      </text>
      <text {...pick(field("worktree"))}>
        {label(field("worktree"), "worktree")}
        <Show when={!across()} fallback={<span style={{ fg: C.text }}>[x] new branch + a worktree of each repo</span>}>
          <Show
            when={target().repo}
            fallback={<span style={{ fg: C.faint }}>n/a: pick repos with space on the repo row</span>}
          >
            <span style={{ fg: C.text }}>
              {form.worktree ? "[x] new branch + worktree" : "[ ] run in the current checkout"}
            </span>
          </Show>
        </Show>
      </text>
      {/* inputs sit on their label's row, in the column every other value uses. */}
      <box flexDirection="row">
        <text {...pick(field("title"))}>{label(field("title"), "title")}</text>
        <input
          flexGrow={1}
          focused={form.field === field("title")}
          value={form.title}
          placeholder="optional, defaults to the prompt's first line"
          onInput={(v: string) => setForm("title", v)}
          backgroundColor={C.panel}
          textColor={C.text}
        />
      </box>
      <box flexDirection="row">
        <text {...pick(field("prompt"))}>{label(field("prompt"), "prompt")}</text>
        <input
          flexGrow={1}
          focused={form.field === field("prompt")}
          value={form.prompt}
          placeholder="what should the agent do? (empty: just open it)"
          onInput={(v: string) => setForm("prompt", v)}
          backgroundColor={C.panel}
          textColor={C.text}
        />
      </box>
      <text fg={C.faint}>
        {"\n  " +
          (across()
            ? `runs in its own folder in the project, with a worktree of ${across()!.join(", ")} on branch arco/<title>`
            : !target().repo
              ? "runs in the project folder, across its repos"
              : form.worktree
                ? `runs in a new worktree next to ${target().label}, on branch arco/<title>`
                : `runs in ${target().label}'s own checkout`)}
      </text>
    </box>
  )
}
