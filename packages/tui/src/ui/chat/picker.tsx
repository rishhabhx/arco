/**
 * what a chat runs on, chosen in four columns: the agent, its account (whom it's signed in as, and how much of its
 * limits is used), the model and the effort. the models are the ones each agent offers its account (Claude Code and
 * Codex say when asked; the others list theirs). ⏎ applies: the next turn runs there, and the conversation goes with
 * it, whichever agent that is.
 */
import type { KeyEvent } from "@opentui/core"
import { useKeyboard, useTerminalDimensions } from "@opentui/solid"
import { createMemo, createSignal, For, onMount, Show } from "solid-js"
import {
  ADAPTERS,
  type AccountProbe,
  type AgentKind,
  type ArcoClient,
  type AccountModel,
  type SessionInfo,
} from "@arco/core"
import { chatCapable } from "@arco/core/chat/acp"
import { AGENT_COLOR, C } from "../theme.ts"
import { click } from "../mouse.ts"
import type { AccountRow } from "../accounts.ts"

const ORDER: AgentKind[] = ["claude", "codex", "opencode", "antigravity", "grok", "fx"]
const COLS = ["agent", "account", "model", "effort"] as const

interface Option {
  id: string | null
  label: string
  note?: string
  color?: string
}

export function ModelPicker(props: {
  client: ArcoClient
  session: SessionInfo
  onClose: () => void
  flash: (text: string, error?: boolean) => void
}) {
  const dims = useTerminalDimensions()
  const s = props.session
  const [installed, setInstalled] = createSignal<AgentKind[]>([s.agent])
  const [accounts, setAccounts] = createSignal<AccountRow[]>([])
  const [probes, setProbes] = createSignal<Record<string, AccountProbe>>({})
  const [listed, setListed] = createSignal<Record<string, string[]>>({})
  const [agent, setAgent] = createSignal<AgentKind>(s.agent)
  const [account, setAccount] = createSignal<string | null>(s.accountId)
  const [model, setModel] = createSignal<string | null>(typeof s.meta.model === "string" ? s.meta.model : null)
  const [effort, setEffort] = createSignal<string | null>(typeof s.meta.effort === "string" ? s.meta.effort : null)
  const [col, setCol] = createSignal(0)
  const [busy, setBusy] = createSignal(false)

  onMount(async () => {
    const [detected, rows, probed] = await Promise.all([
      props.client.request("agents.detect").catch(() => null),
      props.client.request("account.list", { status: true }).catch(() => []),
      props.client.request("account.probes", {}).catch(() => ({})),
    ])
    if (detected)
      setInstalled(
        ORDER.filter((a) => (detected as any)[a]?.installed && chatCapable(a)).concat(
          (detected as any)[s.agent]?.installed ? [] : [s.agent],
        ),
      )
    setAccounts(rows as AccountRow[])
    setProbes(probed as Record<string, AccountProbe>)
    // the other agents' models, as they list them (it takes them a moment).
    const overview = await props.client.request("account.overview", { models: true }).catch(() => [])
    const m: Record<string, string[]> = {}
    for (const o of overview as { id: string; models: string[] | null }[]) if (o.models) m[o.id] = o.models
    setListed(m)
  })

  const agentOpts = createMemo((): Option[] =>
    installed().map((a) => ({ id: a, label: ADAPTERS[a].label, color: AGENT_COLOR[a] })),
  )
  const accountOpts = createMemo((): Option[] =>
    accounts()
      .filter((a) => a.provider === agent())
      .map((a) => {
        const p = probes()[a.id]
        const used = p?.limits?.length ? Math.round(Math.max(...p.limits.map((l) => l.usedPercent))) : null
        return {
          id: a.id,
          label: a.label,
          note: [a.status?.email ?? p?.email, used !== null ? `${used}% used` : null].filter(Boolean).join(" · "),
        }
      }),
  )
  /** the models the chosen account's agent offers: what it said when asked, or what it lists. */
  const models = createMemo((): AccountModel[] => {
    const acc = account() ?? `${agent()}:default`
    const probed = probes()[acc]?.models
    if (probed?.length) return probed
    return (listed()[acc] ?? []).map((id) => ({ id, label: id, efforts: null, isDefault: false }))
  })
  const modelOpts = createMemo((): Option[] => [
    { id: null, label: "its default", note: models().find((m) => m.isDefault && m.id !== "default")?.label },
    ...models()
      .filter((m) => m.id !== "default")
      .map((m) => ({ id: m.id, label: m.label, note: m.label !== m.id ? m.id : undefined })),
  ])
  const effortOpts = createMemo((): Option[] => {
    const m = models().find((x) => x.id === model()) ?? models().find((x) => x.isDefault)
    return [{ id: null, label: "its default" }, ...(m?.efforts ?? []).map((e) => ({ id: e, label: e }))]
  })
  const columns = () => [agentOpts(), accountOpts(), modelOpts(), effortOpts()]
  const chosen = () => [agent(), account(), model(), effort()]
  const choose = (c: number, id: string | null) => {
    if (c === 0 && id && id !== agent()) {
      setAgent(id as AgentKind)
      // another agent: its default account, model and effort, until chosen.
      setAccount(accounts().find((a) => a.provider === id && a.isDefault)?.id ?? `${id}:default`)
      setModel(null)
      setEffort(null)
    } else if (c === 1) {
      setAccount(id)
    } else if (c === 2) {
      setModel(id)
      setEffort(null)
    } else if (c === 3) setEffort(id)
  }
  const step = (by: number) => {
    const list = columns()[col()]!
    if (!list.length) return
    const i = list.findIndex((o) => o.id === chosen()[col()])
    const next = list[Math.max(0, Math.min(list.length - 1, (i < 0 ? 0 : i) + by))]!
    choose(col(), next.id)
  }
  const apply = async () => {
    if (busy()) return
    setBusy(true)
    try {
      await props.client.request("chat.target", {
        id: s.id,
        agent: agent(),
        accountId: account(),
        model: model(),
        effort: effort(),
      })
      props.onClose()
    } catch (e: any) {
      props.flash(`switch: ${e?.message ?? e}${e?.next ? `  (${e.next})` : ""}`, true)
    } finally {
      setBusy(false)
    }
  }

  useKeyboard((key: KeyEvent) => {
    key.stopPropagation()
    key.preventDefault()
    switch (key.name) {
      case "escape":
      case "q":
        return props.onClose()
      case "return":
        return void apply()
      case "left":
      case "h":
        return setCol((c) => Math.max(0, c - 1))
      case "right":
      case "l":
      case "tab":
        return setCol((c) => (key.shift && key.name === "tab" ? Math.max(0, c - 1) : Math.min(COLS.length - 1, c + 1)))
      case "up":
      case "k":
        return step(-1)
      case "down":
      case "j":
        return step(1)
    }
  })

  const width = () => Math.max(60, Math.min(118, dims().width - 4))
  const colW = () => Math.floor((width() - 4) / 4)
  const rows = () => Math.max(4, Math.min(14, dims().height - 10))

  const Column = (p: { c: number }) => {
    const list = () => columns()[p.c]!
    const at = () =>
      Math.max(
        0,
        list().findIndex((o) => o.id === chosen()[p.c]),
      )
    // the window of the list around what's chosen.
    const top = () => Math.max(0, Math.min(at() - Math.floor(rows() / 2), list().length - rows()))
    return (
      <box flexDirection="column" width={colW()} {...click(() => setCol(p.c))}>
        <text fg={col() === p.c ? C.accent : C.dim} wrapMode="none">
          {COLS[p.c]!.toUpperCase()}
        </text>
        <For each={list().slice(top(), top() + rows())}>
          {(o) => {
            const on = () => o.id === chosen()[p.c]
            return (
              <box
                backgroundColor={on() ? (col() === p.c ? C.selection : C.panel) : undefined}
                {...click(() => {
                  setCol(p.c)
                  choose(p.c, o.id)
                })}
              >
                <text wrapMode="none">
                  <span style={{ fg: on() ? C.accent : C.faint }}>{on() ? "› " : "  "}</span>
                  <span style={{ fg: o.color ?? (on() ? C.text : C.dim) }}>{o.label.slice(0, colW() - 3)}</span>
                </text>
                <Show when={o.note}>
                  <text fg={C.faint} wrapMode="none">{`  ${o.note!.slice(0, colW() - 3)}`}</text>
                </Show>
              </box>
            )
          }}
        </For>
        <Show when={!list().length}>
          <text fg={C.faint}>{p.c === 2 ? "  asking…" : "  none"}</text>
        </Show>
      </box>
    )
  }

  return (
    <box
      position="absolute"
      left={0}
      top={0}
      width={dims().width}
      height={dims().height}
      alignItems="center"
      justifyContent="center"
    >
      <box
        border
        borderStyle="rounded"
        borderColor={C.accent}
        backgroundColor={C.bg}
        title=" what this chat runs on "
        titleAlignment="left"
        width={width()}
        flexDirection="column"
        paddingLeft={1}
        paddingRight={1}
      >
        <box flexDirection="row">
          <For each={[0, 1, 2, 3]}>{(c) => <Column c={c} />}</For>
        </box>
        <text> </text>
        <text fg={C.faint} wrapMode="word">
          {busy()
            ? "switching…"
            : "←→ column  ↑↓ choose  ⏎ apply  esc cancel · the conversation goes with it: another agent is given it so far"}
        </text>
      </box>
    </box>
  )
}
