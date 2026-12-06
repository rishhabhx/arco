/**
 * the Settings tab's card for usage limits: whether a session at its limit goes on by itself elsewhere (w), and the
 * accounts it goes on with, in order, with whether each could take it now (W edits the list: add, remove, reorder, the
 * model on each). saved to config.toml's [continue] at once.
 */
import type { KeyEvent } from "@opentui/core"
import { useKeyboard } from "@opentui/solid"
import { createMemo, createSignal, For, onMount, Show } from "solid-js"
import {
  loadContinueTargets,
  saveContinueTargets,
  type AccountOverview,
  type AgentKind,
  type AgentModels,
  type ArcoClient,
  type ContinueTarget,
} from "@arco/core"
import { AGENT_COLOR, C, clockAt } from "../../ui/theme.ts"
import { Card } from "../../ui/card.tsx"
import { click } from "../../ui/mouse.ts"
import type { AccountRow } from "../../ui/accounts.ts"

interface Choice {
  value: string | null
  label: string
  hint?: string
}

/** a list of choices open over the card, and what picking one does. */
interface Pick {
  title: string
  choices: Choice[]
  sel: number
  done: (c: Choice) => void
}

export function ContinueCard(props: {
  client: ArcoClient
  width: number
  accounts: () => AccountRow[]
  models: Partial<Record<AgentKind, AgentModels>>
  loadModels: (agent: AgentKind) => void
  /** whether every session goes on elsewhere at its limit ([sessions] autoContinue). */
  on: () => boolean
  /** turns that on or off (w, or a click on its line). */
  onToggle: () => void
  editing: () => boolean
  setEditing: (on: boolean) => void
  flash: (text: string, error?: boolean) => void
}) {
  const [list, setList] = createSignal<ContinueTarget[]>(loadContinueTargets())
  const [overview, setOverview] = createSignal<AccountOverview[]>([])
  const [sel, setSel] = createSignal(0)
  const [pick, setPick] = createSignal<Pick | null>(null)
  const refresh = () => void props.client.request("account.overview", {}).then(setOverview, () => {})
  onMount(refresh)

  const save = (next: ContinueTarget[], said: string) => {
    try {
      setList(saveContinueTargets(next))
      setSel((i) => Math.max(0, Math.min(i, list().length - 1)))
      props.flash(said)
      refresh()
    } catch (e: any) {
      props.flash(`continue: ${e?.message ?? e}`, true)
    }
  }

  /** whether an account could take the work now, as the daemon sees it. */
  const state = (id: string): { text: string; fg: string } => {
    const o = overview().find((a) => a.id === id)
    if (!overview().length) return { text: "…", fg: C.faint }
    if (!o) return { text: "arco has no such account", fg: C.red }
    if (!o.installed) return { text: "its agent isn't installed", fg: C.red }
    if (o.signedIn === false) return { text: "not signed in", fg: C.yellow }
    if (o.limit.limited)
      return {
        text: o.limit.resetAt ? `at its limit until ${clockAt(o.limit.resetAt)}` : "at its limit",
        fg: C.yellow,
      }
    return {
      text: o.limit.usedPercent !== null ? `free · ${o.limit.usedPercent}% of its limit used` : "free",
      fg: C.green,
    }
  }

  const modelChoices = (agent: AgentKind): Choice[] => {
    const m = props.models[agent]
    return [
      { value: null, label: "default", hint: "the session's own model on its provider, else that agent's default" },
      ...(m?.models ?? []).map((x) => ({ value: x.id, label: x.id, hint: x.label !== x.id ? x.label : undefined })),
    ]
  }
  const chooseModel = (account: string, done: (model: string | null) => void) => {
    const agent = account.split(":")[0] as AgentKind
    props.loadModels(agent)
    setPick({ title: `model on ${account}`, choices: modelChoices(agent), sel: 0, done: (c) => done(c.value) })
  }
  const add = () => {
    const rows = props.accounts()
    if (!rows.length) return props.flash("Finding accounts…")
    setPick({
      title: "go on with which account",
      choices: rows.map((a) => ({ value: a.id, label: a.id, hint: state(a.id).text })),
      sel: 0,
      done: (c) =>
        chooseModel(c.value!, (model) => {
          save([...list(), { account: c.value!, model, effort: null }], `Added ${c.value}${model ? ` (${model})` : ""}`)
          setSel(list().length - 1)
        }),
    })
  }
  const move = (d: number) => {
    const i = sel()
    const j = i + d
    if (j < 0 || j >= list().length) return
    const next = [...list()]
    const [item] = next.splice(i, 1)
    next.splice(j, 0, item!)
    save(next, `${item!.account} is now ${j + 1} of ${next.length}`)
    setSel(j)
  }

  useKeyboard((key: KeyEvent) => {
    if (!props.editing()) return
    key.stopPropagation()
    key.preventDefault()
    const p = pick()
    if (p) {
      if (key.name === "up" || key.name === "k") setPick({ ...p, sel: Math.max(0, p.sel - 1) })
      else if (key.name === "down" || key.name === "j")
        setPick({ ...p, sel: Math.min(p.choices.length - 1, p.sel + 1) })
      else if (key.name === "return" || key.name === "space") {
        setPick(null)
        p.done(p.choices[p.sel]!)
      } else if (key.name === "escape") setPick(null)
      return
    }
    const cur = list()[sel()]
    if (key.shift && (key.name === "k" || key.name === "up")) return move(-1)
    if (key.shift && (key.name === "j" || key.name === "down")) return move(1)
    switch (key.name) {
      case "up":
      case "k":
        return setSel((i) => Math.max(0, i - 1))
      case "down":
      case "j":
        return setSel((i) => Math.min(Math.max(0, list().length - 1), i + 1))
      case "a":
        return add()
      case "x":
      case "delete":
      case "backspace":
        if (!cur) return
        return save(
          list().filter((_, k) => k !== sel()),
          `Removed ${cur.account}`,
        )
      case "return":
      case "m":
        if (!cur) return add()
        return chooseModel(cur.account, (model) =>
          save(
            list().map((t, k) => (k === sel() ? { ...t, model } : t)),
            `${cur.account}: ${model ?? "default model"}`,
          ),
        )
      case "escape":
      case "w":
        setPick(null)
        return props.setEditing(false)
    }
  })

  const ACCOUNT_W = 22
  const MODEL_W = 22
  const pickRows = createMemo(() => {
    const p = pick()
    if (!p) return []
    const room = 8
    const start = Math.max(0, Math.min(p.sel - Math.floor(room / 2), p.choices.length - room))
    return p.choices.slice(start, start + room).map((c, k) => ({ c, i: start + k }))
  })

  return (
    <Card
      title="At its usage limit · where a session goes on by itself"
      icon="alert"
      hint={props.editing() ? "↑↓ choose  a add  x remove  ⇧↑↓ move  ⏎ model  esc done" : "w switch  W edit the list"}
      width={props.width}
      accent={props.editing()}
    >
      <text wrapMode="none" {...click(props.onToggle)}>
        <span style={{ fg: C.dim }}>{"w  go on elsewhere by itself".padEnd(34)}</span>
        <For each={[true, false]}>
          {(o) => (
            <span style={{ fg: props.on() === o ? C.bg : C.text, bg: props.on() === o ? C.accent : undefined }}>
              {o ? " on " : " off "}
            </span>
          )}
        </For>
        <span style={{ fg: C.faint }}>
          {"  off: it waits for the reset (u), or you move it (w on the dashboard)".slice(0, props.width - 48)}
        </span>
      </text>
      <Show
        when={list().length}
        fallback={
          <text
            fg={C.faint}
            wrapMode="none"
            {...click(() => {
              props.setEditing(true)
              add()
            })}
          >
            {
              "   No accounts yet: W, then a, adds one (or click here). A session goes on with the first that isn't at its limit too."
            }
          </text>
        }
      >
        <For each={list()}>
          {(t, i) => {
            const on = () => props.editing() && sel() === i()
            const agent = t.account.split(":")[0]!
            return (
              <box
                backgroundColor={on() ? C.selection : undefined}
                {...click(() => {
                  props.setEditing(true)
                  setSel(i())
                })}
              >
                <text wrapMode="none">
                  <span style={{ fg: on() ? C.accent : C.faint }}>{on() ? " › " : "   "}</span>
                  <span style={{ fg: C.faint }}>{`${i() + 1}  `}</span>
                  <span style={{ fg: AGENT_COLOR[agent] ?? C.text }}>
                    {t.account.padEnd(ACCOUNT_W).slice(0, ACCOUNT_W)}
                  </span>
                  <span style={{ fg: t.model ? C.text : C.dim }}>
                    {(t.model ?? "default model").padEnd(MODEL_W).slice(0, MODEL_W)}
                  </span>
                  <span style={{ fg: state(t.account).fg }}>{state(t.account).text}</span>
                </text>
              </box>
            )
          }}
        </For>
      </Show>
      <text wrapMode="none" fg={C.faint}>
        {"   Same provider (Claude Code, Codex): the conversation itself moves. Another agent: it takes over, given the whole conversation.".slice(
          0,
          props.width - 4,
        )}
      </text>
      <Show when={pick()}>
        <text fg={C.accent}>{`   ${pick()!.title}`}</text>
        <For each={pickRows()}>
          {({ c, i }) => (
            <box
              backgroundColor={i === pick()!.sel ? C.selection : undefined}
              {...click(() => {
                const p = pick()!
                setPick(null)
                p.done(c)
              })}
            >
              <text wrapMode="none">
                <span style={{ fg: i === pick()!.sel ? C.accent : C.faint }}>
                  {i === pick()!.sel ? "   › " : "     "}
                </span>
                <span style={{ fg: C.text }}>{c.label.padEnd(26)}</span>
                <span style={{ fg: C.faint }}>{c.hint ?? ""}</span>
              </text>
            </box>
          )}
        </For>
      </Show>
    </Card>
  )
}
