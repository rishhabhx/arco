/**
 * Switch a session to another account or model (w on the dashboard).
 *
 * Another account of the same provider, or another model or effort: the same conversation goes on
 * (the agent stops between turns and resumes it). An account of another provider can't take a
 * conversation over, so that is a hand-off: the other agent starts in the same worktree, told the
 * task, the changes so far and the last screen. The dialog says which one each choice is.
 */
import type { KeyEvent } from "@opentui/core"
import { useKeyboard } from "@opentui/solid"
import { createMemo, createSignal, For, Show } from "solid-js"
import { createStore } from "solid-js/store"
import {
  ADAPTERS,
  CARRY_PROVIDERS,
  EFFORT_AGENTS,
  listModels,
  type AccountInfo,
  type AccountStatus,
  type AgentKind,
  type AgentModels,
  type ArcoClient,
  type Params,
  type SessionInfo,
} from "@arco/core"
import { AGENT_COLOR, C } from "./theme.ts"

export type AccountRow = AccountInfo & {
  running: number
  status?: AccountStatus
  /** A sign-in (or sign-out) still running for the account: its session. */
  signingIn?: string | null
}

/** "you@x.com · team", or what arco knows instead. */
export function whoIs(st: AccountStatus | undefined): { text: string; known: boolean } {
  if (!st) return { text: "checking…", known: false }
  if (st.signedIn === null) return { text: "sign-in unknown", known: false }
  if (!st.signedIn) return { text: "not signed in", known: false }
  return { text: [st.email ?? st.method ?? "signed in", st.plan].filter(Boolean).join(" · "), known: true }
}

const FIELDS = ["account", "model", "effort"] as const
type Field = (typeof FIELDS)[number]
export const SWITCH_W = 76
export const SWITCH_H = 13

export function Switcher(props: {
  client: ArcoClient
  session: SessionInfo
  accounts: AccountRow[]
  left: number
  top: number
  onClose: () => void
  onDone: (next: SessionInfo, message: string) => void
  onError: (message: string) => void
}) {
  const s = () => props.session
  const curModel = () => (typeof s().meta.model === "string" ? (s().meta.model as string) : "default")
  const curEffort = () => (typeof s().meta.effort === "string" ? (s().meta.effort as string) : "default")
  /** Its own provider's accounts first (the current one first), then the other providers'. */
  const targets = createMemo(() => {
    const mine = props.accounts.filter((a) => a.provider === s().agent)
    const others = props.accounts.filter((a) => a.provider !== s().agent)
    const cur = mine.filter((a) => a.id === s().accountId)
    return [...cur, ...mine.filter((a) => a.id !== s().accountId), ...others]
  })
  const [field, setField] = createSignal<Field>("account")
  const [index, setIndex] = createSignal(0)
  const target = () => targets()[Math.min(index(), Math.max(0, targets().length - 1))]
  const agentOf = (): AgentKind => (target()?.provider ?? s().agent) as AgentKind
  const [models, setModels] = createStore<Partial<Record<AgentKind, AgentModels>>>({})
  const load = (agent: AgentKind) => {
    if (!models[agent]) void listModels(agent).then((m) => setModels(agent, m))
  }
  load(s().agent)
  const [model, setModel] = createSignal(curModel())
  const [effort, setEffort] = createSignal(curEffort())
  const [armed, setArmed] = createSignal(false)
  const [busy, setBusy] = createSignal(false)

  /** What Enter does for the chosen account. */
  const mode = createMemo((): "switch" | "handoff" | "none" => {
    const t = target()
    if (!t) return "none"
    if (t.provider !== s().agent) return s().kind === "task" ? "handoff" : "none"
    if (t.id !== s().accountId && !CARRY_PROVIDERS.includes(t.provider)) return s().kind === "task" ? "handoff" : "none"
    return "switch"
  })
  const modelChoices = createMemo(() => {
    const listed = (models[agentOf()]?.models ?? []).map((m) => m.id)
    return ["default", ...listed, ...(model() !== "default" && !listed.includes(model()) ? [model()] : [])]
  })
  const effortChoices = createMemo(() => {
    const agent = agentOf()
    const m = models[agent]
    const own = m?.models.find((x) => x.id === model())?.efforts
    if (!EFFORT_AGENTS.includes(agent) || (own && !own.length) || mode() === "handoff") return []
    const levels = own ?? m?.efforts ?? []
    return ["default", ...levels, ...(effort() !== "default" && !levels.includes(effort()) ? [effort()] : [])]
  })
  const cycle = <T,>(list: T[], cur: T, d: number) => list[(list.indexOf(cur) + d + list.length) % list.length]!

  const chooseAccount = (d: number) => {
    const n = targets().length
    if (!n) return
    const next = (index() + d + n) % n
    const before = agentOf()
    setIndex(next)
    setArmed(false)
    // Another agent's models: start from its default.
    if (agentOf() !== before) {
      load(agentOf())
      setModel(agentOf() === s().agent ? curModel() : "default")
      setEffort(agentOf() === s().agent ? curEffort() : "default")
    }
  }

  const submit = async () => {
    if (busy()) return
    const t = target()
    const m = mode()
    if (!t || m === "none")
      return props.onError(`${s().id} is a ${s().kind} session; only tasks can be handed to another agent.`)
    if (m === "switch") {
      const changed = t.id !== s().accountId || model() !== curModel() || effort() !== curEffort()
      if (!changed) return props.onError("That's what it runs now: pick another account, model or effort.")
      if (s().status === "working" && !armed()) {
        setArmed(true)
        return props.onError(`${s().id} is in the middle of a turn: ⏎ again stops it there and switches.`)
      }
    }
    setBusy(true)
    try {
      if (m === "switch") {
        const params: Params<"session.switch"> = { id: s().id, force: armed() }
        if (t.id !== s().accountId) params.accountId = t.id
        if (model() !== curModel()) params.model = model()
        if (effort() !== curEffort()) params.effort = effort()
        const next: SessionInfo = await props.client.request("session.switch", params)
        props.onDone(
          next,
          `${s().id} goes on with ${[t.id !== s().accountId ? t.id : null, model() !== curModel() ? model() : null, effort() !== curEffort() ? `effort ${effort()}` : null].filter(Boolean).join(", ")}`,
        )
      } else {
        const next: SessionInfo = await props.client.request("session.handoff", {
          id: s().id,
          agent: t.provider,
          accountId: t.id,
          model: model() === "default" ? undefined : model(),
        })
        props.onDone(next, `${ADAPTERS[next.agent].label} on ${t.id} continues ${s().id} as ${next.id}`)
      }
    } catch (e: any) {
      props.onError(`switch: ${e?.message ?? e}${e?.next ? `  (${e.next})` : ""}`)
    } finally {
      setBusy(false)
    }
  }

  useKeyboard((key: KeyEvent) => {
    key.stopPropagation()
    key.preventDefault()
    const f = field()
    const d = key.name === "left" ? -1 : key.name === "right" ? 1 : 0
    if (key.name === "escape") props.onClose()
    else if (key.name === "tab" || key.name === "down" || key.name === "up") {
      const step = key.name === "up" || (key.name === "tab" && key.shift) ? -1 : 1
      setField(FIELDS[(FIELDS.indexOf(f) + step + FIELDS.length) % FIELDS.length]!)
    } else if (key.name === "return") void submit()
    else if (d && f === "account") chooseAccount(d)
    else if (d && f === "model") {
      setModel(cycle(modelChoices(), model(), d))
      setArmed(false)
      if (!effortChoices().includes(effort())) setEffort("default")
    } else if (d && f === "effort" && effortChoices().length) {
      setEffort(cycle(effortChoices(), effort(), d))
      setArmed(false)
    }
  })

  const label = (f: Field, text: string) => (
    <span style={{ fg: field() === f ? C.accent : C.dim }}>{(field() === f ? "▸ " : "  ") + text.padEnd(9)}</span>
  )
  const arrows = (f: Field, on: boolean) => ({ fg: field() === f && on ? C.accent : C.faint })
  const now = () =>
    [
      s().accountId ?? s().agent,
      curModel() === "default" ? `${s().agent}'s default model` : curModel(),
      curEffort() === "default" ? null : `effort ${curEffort()}`,
    ]
      .filter(Boolean)
      .join(" · ")
  const explain = () => {
    const t = target()
    if (!t) return "no accounts"
    const m = mode()
    if (m === "none") return `${ADAPTERS[t.provider].label} can't take over a ${s().kind} session.`
    if (m === "handoff") {
      return t.provider === s().agent
        ? `${ADAPTERS[t.provider].label} can't move a conversation: a hand-off continues the task on ${t.id}, told what happened.`
        : `hand-off: ${ADAPTERS[t.provider].label} starts fresh in the same worktree, told the task, the changes and the screen.`
    }
    return t.id === s().accountId
      ? "same account: the conversation resumes with the new model or effort."
      : "same conversation, resumed on this account (between turns)."
  }

  return (
    <box
      position="absolute"
      left={props.left}
      top={props.top}
      width={SWITCH_W}
      height={SWITCH_H}
      border
      borderStyle="rounded"
      borderColor={C.accent}
      title={` Switch ${s().id} · ${s().title.slice(0, 40)} `}
      backgroundColor={C.panelAlt}
      flexDirection="column"
      paddingLeft={1}
      paddingRight={1}
    >
      <text wrapMode="none">
        <span style={{ fg: C.dim }}>{"  now      "}</span>
        <span style={{ fg: AGENT_COLOR[s().agent] ?? C.text }}>{now()}</span>
      </text>
      <text> </text>
      <text wrapMode="none">
        {label("account", "account")}
        <span style={arrows("account", targets().length > 1)}>◂ </span>
        <span
          style={{ fg: C.bg, bg: AGENT_COLOR[target()?.provider ?? s().agent] ?? C.accent }}
        >{` ${target()?.id ?? "none"} `}</span>
        <span style={arrows("account", targets().length > 1)}> ▸</span>
        <span style={{ fg: whoIs(target()?.status).known ? C.text : C.dim }}>
          {`  ${whoIs(target()?.status).text}`.slice(0, 40)}
        </span>
        <span style={{ fg: C.faint }}>
          {targets().length > 1 ? `  ${Math.min(index(), targets().length - 1) + 1} of ${targets().length}` : ""}
        </span>
      </text>
      <text wrapMode="none" fg={mode() === "switch" ? C.green : mode() === "handoff" ? C.yellow : C.red}>
        {`             ${explain()}`.slice(0, SWITCH_W - 4)}
      </text>
      <text wrapMode="none">
        {label("model", "model")}
        <span style={arrows("model", true)}>◂ </span>
        <span style={{ fg: model() === "default" ? C.dim : C.text }}>
          {model() === "default" ? `${agentOf()}'s default` : model()}
        </span>
        <span style={arrows("model", true)}> ▸</span>
        <span style={{ fg: C.faint }}>
          {models[agentOf()]
            ? `  ${modelChoices().indexOf(model()) + 1} of ${modelChoices().length}`
            : "  finding models…"}
        </span>
      </text>
      <text wrapMode="none">
        {label("effort", "effort")}
        <Show
          when={effortChoices().length}
          fallback={<span style={{ fg: C.faint }}>{mode() === "handoff" ? "the other agent's own" : "n/a"}</span>}
        >
          <For each={effortChoices()}>
            {(e) => (
              <span
                style={{ fg: effort() === e ? C.bg : C.text, bg: effort() === e ? C.accent : undefined }}
              >{` ${e} `}</span>
            )}
          </For>
        </Show>
      </text>
      <text> </text>
      <text wrapMode="none" fg={armed() ? C.yellow : C.faint}>
        {armed()
          ? `  ${s().id} is mid-turn: ⏎ again stops that turn and switches`
          : busy()
            ? "  switching…"
            : `  ${mode() === "handoff" ? "⏎ hand off" : "⏎ switch"}   ↑↓ field   ←→ change   esc cancel`}
      </text>
    </box>
  )
}
