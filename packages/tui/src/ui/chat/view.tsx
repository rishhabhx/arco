/**
 * a chat drawn by arco (daemon/chat.ts), for the arco agent in the Agent tab and in a project's dashboard: what it
 * runs on (the agent, model, effort, account and whom that's signed in as, and how much of its limits is used), the
 * conversation (ui/chat/items.tsx), and the box to write in (ui/chat/composer.tsx). when the agent asks whether
 * something may run, y allows it, a allows it from now on, n says no.
 *
 * while writing: ctrl+f finds in the chat (⏎ older, shift+⏎ newer, esc done). ctrl+t hides tool calls and thinking,
 * or shows them again. ctrl+↑ picks a message: ↑↓ move; on one of yours e edits it (the chat goes on from there), on a
 * queued one ⏎ sends it now and x takes it back; on a reply f forks a new chat from it; ⏎ opens or folds tool calls;
 * c copies; esc is done.
 */
import { type KeyEvent, RGBA, SyntaxStyle } from "@opentui/core"
import { useKeyboard } from "@opentui/solid"
import { createEffect, createMemo, createSignal, For, Index, on, onCleanup, onMount, Show } from "solid-js"
import { ADAPTERS, type AccountProbe, type ArcoClient, type SessionInfo } from "@arco/core"
import type { ChatItem } from "@arco/core/chat/types"
import { keymap } from "@arco/core/platform/keybindings"
import { AGENT_COLOR, C, SPIN } from "../theme.ts"
import { click } from "../mouse.ts"
import type { Renderer } from "../terminal.ts"
import { copyText } from "../clipboard.ts"
import { loadUiState, saveUiState } from "../uistate.ts"
import { createChat } from "./state.ts"
import { ChatRow, type Mark } from "./items.tsx"
import { Composer, type ComposerApi } from "./composer.tsx"
import { findMatches, hidden, type Row, rowsOf, searchText } from "./logic.ts"

type Of<K extends ChatItem["kind"]> = Extract<ChatItem, { kind: K }>

export interface ChatViewProps {
  client: ArcoClient
  renderer: Renderer
  session: () => SessionInfo | null
  /** this view has the keys: it's shown, and nothing is open over it. */
  active: () => boolean
  /** the box to write in has the keys. */
  typing: () => boolean
  setTyping: (on: boolean) => void
  /** open a session the chat started (its terminal), or a chat forked from this one. */
  onOpen: (id: string) => void
  flash: (text: string, error?: boolean) => void
  /** said in the box before anything's written. */
  placeholder?: string
  /** what's said while the chat is empty. */
  empty?: () => string[]
  /** given a way to ask for the session the chat started last (o opens it). */
  onStartedChange?: (last: () => string | null) => void
}

const stop = (key: KeyEvent) => {
  key.preventDefault()
  key.stopPropagation()
}

export function ChatView(p: ChatViewProps) {
  const chat = createChat(p.client, () => p.session()?.id ?? null)
  const [tick, setTick] = createSignal(0)
  const spin = setInterval(() => setTick((t) => t + 1), 120)
  onCleanup(() => clearInterval(spin))
  // whom the chat's account is signed in as and how much of its limits is used: asked again every minute.
  const [probes, setProbes] = createSignal<Record<string, AccountProbe>>({})
  const loadProbes = () =>
    void p.client.request("account.probes", {}).then(
      (r) => setProbes(r as Record<string, AccountProbe>),
      () => {},
    )
  onMount(loadProbes)
  const probeTimer = setInterval(loadProbes, 60_000)
  onCleanup(() => clearInterval(probeTimer))

  const syntax = SyntaxStyle.fromStyles(
    {
      default: { fg: RGBA.fromHex(C.text) },
      conceal: { fg: RGBA.fromHex(C.faint) },
      "markup.heading": { fg: RGBA.fromHex(C.accent), bold: true },
      "markup.strong": { fg: RGBA.fromHex(C.text), bold: true },
      "markup.italic": { fg: RGBA.fromHex(C.text), italic: true },
      "markup.raw": { fg: RGBA.fromHex(C.cyan) },
      "markup.link": { fg: RGBA.fromHex(C.accent), underline: true },
      "markup.list": { fg: RGBA.fromHex(C.dim) },
      "markup.quote": { fg: RGBA.fromHex(C.dim), italic: true },
      keyword: { fg: RGBA.fromHex("#ff7b72"), bold: true },
      string: { fg: RGBA.fromHex("#a5d6ff") },
      comment: { fg: RGBA.fromHex("#8b949e"), italic: true },
      number: { fg: RGBA.fromHex("#79c0ff") },
      function: { fg: RGBA.fromHex("#d2a8ff") },
      type: { fg: RGBA.fromHex("#ffa657") },
    },
    p.renderer.nativeScene,
  )

  const pending = () => chat.pending()
  const working = () => p.session()?.status === "working"

  // tool calls and thinking hidden (zen), remembered between runs; groups of tool calls opened.
  const [zen, setZen] = createSignal(Boolean(loadUiState().chatZen))
  const [open, setOpen] = createSignal<ReadonlySet<string>>(new Set())
  const toggle = (id: string) =>
    setOpen((s) => {
      const n = new Set(s)
      if (n.has(id)) n.delete(id)
      else n.add(id)
      return n
    })
  const rows = createMemo(() => rowsOf(chat.items(), { zen: zen(), open: open() }))

  // find: what's looked for, the items that mention it, and which one it's on.
  const [finding, setFinding] = createSignal(false)
  const [query, setQuery] = createSignal("")
  const matches = createMemo(() => findMatches(chat.items(), query()))
  const [found, setFound] = createSignal(-1)
  // the message cursor (ctrl+↑): which row it's on.
  const [cursor, setCursor] = createSignal<number | null>(null)

  let composer: ComposerApi | undefined
  let scroll: any

  /** the row an item is drawn in (a group, for a tool call folded into one). */
  const rowOf = (index: number): number =>
    rows().findIndex((r) => (r.type === "item" ? r.index === index : r.indexes.includes(index)))
  const rowId = (r: Row) => (r.type === "group" ? r.id : chat.items()[r.index]!.id)
  const into = (row: number) => {
    const r = rows()[row]
    if (r) scroll?.scrollChildIntoView?.(`chat-row-${rowId(r)}`, { align: "nearest", inset: 1 })
  }
  /** find lands on the i-th match: a tool call in a fold opens it. */
  const land = (i: number) => {
    const m = matches()
    if (!m.length) return setFound(-1)
    const k = ((i % m.length) + m.length) % m.length
    setFound(k)
    const it = chat.items()[m[k]!]!
    if (it.kind === "tool" || it.kind === "thinking") {
      if (zen()) setZen(false)
      const r = rows()[rowOf(m[k]!)]
      if (r?.type === "group") toggle(r.id)
    }
    setTimeout(() => into(rowOf(m[k]!)), 0)
  }
  createEffect(on(query, () => land(matches().length - 1)))

  const markOf = (row: number): Mark => {
    if (cursor() === row) return "cursor"
    const f = found()
    if (finding() && f >= 0 && rowOf(matches()[f] ?? -1) === row) return "found"
    return null
  }

  /** a reply says who wrote it when the one before wasn't the same agent's and model's reply. */
  const headed = (i: number) => {
    const items = chat.items()
    const it = items[i] as Of<"assistant">
    for (let j = i - 1; j >= 0; j--) {
      const prev = items[j]!
      if (hidden(prev) || prev.kind === "tool" || prev.kind === "thinking" || prev.kind === "approval") continue
      return !(prev.kind === "assistant" && prev.agent === it.agent && prev.model === it.model)
    }
    return true
  }

  const answer = (allow: boolean, always = false) => {
    const a = pending()
    if (!a) return
    void chat.answer(a.id, allow, always).catch((e: any) => p.flash(`answer: ${e?.message ?? e}`, true))
  }
  p.onStartedChange?.(() => chat.sessions().at(-1) ?? null)

  /** the item under the message cursor, when it's one item (not a fold). */
  const cursorItem = (): ChatItem | null => {
    const c = cursor()
    const r = c === null ? null : rows()[c]
    return r?.type === "item" ? chat.items()[r.index]! : null
  }
  const moveCursor = (to: number) => {
    const n = rows().length
    if (!n) return
    const c = Math.max(0, Math.min(n - 1, to))
    setCursor(c)
    into(c)
  }
  const userNumber = (it: ChatItem) => chat.items().indexOf(it) + 1
  /** the fold a tool call (shown on its own) belongs to: its first item's id. */
  const foldOf = (index: number): string | null => {
    const items = chat.items()
    let start = index
    for (let j = index - 1; j >= 0; j--) {
      const x = items[j]!
      if (hidden(x)) continue
      if (x.kind !== "tool" && x.kind !== "thinking") break
      start = j
    }
    return items[start]!.id
  }

  const onCursorKey = (key: KeyEvent) => {
    const c = cursor()!
    const r = rows()[c]
    const it = cursorItem()
    if (key.name === "escape") return setCursor(null)
    if (key.name === "up" || key.name === "k") return moveCursor(c - 1)
    if (key.name === "down" || key.name === "j") return moveCursor(c + 1)
    if (key.name === "home" || key.name === "g") return moveCursor(0)
    if (key.name === "end") return moveCursor(rows().length - 1)
    if (key.name === "return") {
      if (r?.type === "group") return toggle(r.id)
      if (it?.kind === "user" && it.queued)
        return void chat.sendNow(it.id).then(
          () => setCursor(null),
          (e: any) => p.flash(`send now: ${e?.message ?? e}`, true),
        )
      if (it && (it.kind === "tool" || it.kind === "thinking") && r?.type === "item") {
        const f = foldOf(r.index)
        if (f && open().has(f)) toggle(f)
      }
      if (it?.kind === "notice" && it.session) return p.onOpen(it.session)
      return
    }
    if (key.name === "x" && it?.kind === "user" && it.queued)
      return void chat.withdraw(it.id).then(
        () => p.flash("Taken back: ↑ in the box brings it back"),
        (e: any) => p.flash(`take back: ${e?.message ?? e}`, true),
      )
    if (key.name === "e" && it?.kind === "user") {
      if (it.queued)
        return void chat.withdraw(it.id).then(
          (t) => {
            setCursor(null)
            composer?.setText(t)
          },
          (e: any) => p.flash(`edit: ${e?.message ?? e}`, true),
        )
      if (working()) return p.flash("The agent is working: wait for its turn to end, or stop it (ctrl+c), then edit.")
      setCursor(null)
      return composer?.edit(it.id, userNumber(it), it.text)
    }
    if (key.name === "f" && it?.kind === "assistant")
      return void chat.fork(it.id).then(
        (s: SessionInfo) => {
          setCursor(null)
          p.flash(`Forked: a new chat goes on from that reply`)
          p.onOpen(s.id)
        },
        (e: any) => p.flash(`fork: ${e?.message ?? e}`, true),
      )
    if (key.name === "c") {
      const text =
        r?.type === "group" ? r.indexes.map((i) => searchText(chat.items()[i]!)).join("\n") : it ? searchText(it) : ""
      if (text) void copyText(p.renderer, text).then((ok) => p.flash(ok ? "Copied" : "Couldn't copy", !ok))
    }
  }

  useKeyboard((pressed: KeyEvent) => {
    if (!p.active()) return
    // the key as the chat knows it (picking a message: as picking knows it), after keybindings.json.
    const key = keymap().remap(cursor() !== null ? "chat.pick" : "chat", pressed) as KeyEvent | null
    if (!key) return
    if (pending() && cursor() === null && !finding()) {
      if (key.name === "y") return answer(true)
      if (key.name === "a" && pending()!.canAlways) return answer(true, true)
      if (key.name === "n") return answer(false)
    }
    if (cursor() !== null) {
      stop(key)
      return onCursorKey(key)
    }
    if (finding()) {
      const newer = (key.name === "return" && key.shift) || key.name === "down"
      if (key.name === "escape" || key.name === "up" || newer) stop(key)
      if (key.name === "escape") {
        setFinding(false)
        return setFound(-1)
      }
      if (newer) return land(found() + 1)
      if (key.name === "up") return land(found() - 1)
      return
    }
    if (key.ctrl && key.name === "f") {
      stop(key)
      p.setTyping(true)
      setFinding(true)
      return
    }
    if (key.ctrl && key.name === "t") {
      stop(key)
      const next = !zen()
      setZen(next)
      saveUiState({ chatZen: next })
      return p.flash(next ? "Tool calls and thinking hidden (ctrl+t shows them)" : "Tool calls and thinking shown")
    }
    if (key.ctrl && key.name === "up") {
      stop(key)
      p.setTyping(true)
      return moveCursor(rows().length - 1)
    }
  })

  // leaving the chat (esc from the box) puts away find and the cursor too.
  createEffect(
    on(p.typing, (t) => {
      if (!t) {
        setFinding(false)
        setCursor(null)
      }
    }),
  )

  /** what the chat runs on, in a line: agent, model, effort, account, whom, limits. */
  const target = () => {
    const s = p.session()
    if (!s) return []
    const probe = s.accountId ? probes()[s.accountId] : undefined
    const limits = (probe?.limits ?? [])
      .filter((l) => !l.resetsAt || l.resetsAt > Date.now())
      .map((l) => `${l.name} ${Math.round(l.usedPercent)}%`)
      .join(" · ")
    return [
      { text: `● ${ADAPTERS[s.agent].label}`, fg: AGENT_COLOR[s.agent] ?? C.text },
      { text: `  ${typeof s.meta.model === "string" ? s.meta.model : "default model"}`, fg: C.text },
      { text: typeof s.meta.effort === "string" ? ` · effort ${s.meta.effort}` : "", fg: C.dim },
      { text: s.accountId ? `  ${s.accountId}` : "", fg: C.dim },
      { text: probe?.email ? ` · ${probe.email}` : "", fg: C.dim },
      { text: limits ? `  ${limits}` : "", fg: C.faint },
    ]
  }

  // a chat opened, or switched to: its end.
  createEffect(
    on(chat.loaded, (l) => {
      if (l) setTimeout(() => scroll?.scrollTo?.({ x: 0, y: 1e9 }), 30)
    }),
  )

  /** what the message cursor can do where it is. */
  const cursorHint = () => {
    const r = cursor() === null ? null : rows()[cursor()!]
    const it = cursorItem()
    const can = [
      r?.type === "group" ? "⏎ open" : "",
      it?.kind === "user" && it.queued ? "⏎ send now  x take back  e write again" : "",
      it?.kind === "user" && !it.queued ? "e edit from here" : "",
      it?.kind === "assistant" ? "f fork a new chat from here" : "",
      it?.kind === "notice" && it.session ? "⏎ open" : "",
      "c copy",
    ].filter(Boolean)
    return `↑↓ pick a message  ${can.join("  ")}  esc done`
  }

  return (
    <box flexDirection="column" flexGrow={1} flexShrink={1} minHeight={0} overflow="hidden">
      <box flexDirection="row" height={1} flexShrink={0} paddingLeft={1}>
        <text wrapMode="none" flexGrow={1}>
          <For each={target()}>{(seg) => <span style={{ fg: seg.fg }}>{seg.text}</span>}</For>
        </text>
        <text fg={C.faint} wrapMode="none">
          {`${zen() ? "tools hidden · " : ""}w switch `}
        </text>
      </box>
      <scrollbox
        ref={(r: any) => (scroll = r)}
        flexGrow={1}
        flexShrink={1}
        minHeight={0}
        stickyScroll
        stickyStart="bottom"
        paddingLeft={1}
        paddingRight={1}
      >
        <Show when={chat.loaded() && !chat.items().length && p.empty}>
          <box flexDirection="column" paddingTop={1} flexShrink={0}>
            <For each={p.empty!()}>
              {(l) => (
                <text fg={C.dim} wrapMode="word" flexShrink={0}>
                  {l || " "}
                </text>
              )}
            </For>
          </box>
        </Show>
        <Index each={rows()}>
          {(row, i) => (
            <ChatRow
              row={row}
              items={chat.items}
              tick={tick}
              syntax={syntax}
              mark={() => markOf(i)}
              headed={headed}
              started={chat.started}
              onOpen={p.onOpen}
              onToggle={toggle}
            />
          )}
        </Index>
        <Show when={working() && !pending()}>
          <text fg={C.cyan} paddingLeft={2} flexShrink={0}>{`${SPIN[tick() % SPIN.length]} working…`}</text>
        </Show>
      </scrollbox>
      <Show when={pending()}>
        {(a) => (
          <box flexDirection="column" flexShrink={0} backgroundColor={C.panel} paddingLeft={1} paddingRight={1}>
            <text
              fg={C.yellow}
              wrapMode="word"
            >{`${ADAPTERS[p.session()!.agent].label} asks to run ${a().tool}: ${a().detail}`}</text>
            <box flexDirection="row" height={1}>
              <box {...click(() => answer(true))} backgroundColor={C.accent} marginRight={2}>
                <text fg={C.bg}>{" y allow "}</text>
              </box>
              <Show when={a().canAlways}>
                <box {...click(() => answer(true, true))} backgroundColor={C.panelAlt} marginRight={2}>
                  <text fg={C.text}>{" a allow from now on "}</text>
                </box>
              </Show>
              <box {...click(() => answer(false))} backgroundColor={C.panelAlt}>
                <text fg={C.text}>{" n no "}</text>
              </box>
            </box>
          </box>
        )}
      </Show>
      <Show when={finding()}>
        <box flexDirection="row" height={1} flexShrink={0} backgroundColor={C.panel} paddingLeft={1}>
          <text fg={C.accent} wrapMode="none">
            {"find "}
          </text>
          <input
            flexGrow={1}
            focused={finding() && p.active()}
            value={query()}
            placeholder="in this chat"
            onInput={(v: string) => setQuery(v)}
            onSubmit={() => land(found() - 1)}
            backgroundColor={C.panel}
            textColor={C.text}
          />
          <text fg={C.faint} wrapMode="none">
            {`  ${matches().length ? `${found() + 1}/${matches().length}` : query() ? "none" : ""}  ⏎ older  shift+⏎ newer  esc done `}
          </text>
        </box>
      </Show>
      <Show when={cursor() !== null}>
        <text fg={C.faint} wrapMode="none" paddingLeft={1} flexShrink={0}>
          {cursorHint()}
        </text>
      </Show>
      <Composer
        chat={chat}
        session={p.session}
        active={() => p.active() && !pending()}
        typing={p.typing}
        setTyping={p.setTyping}
        blocked={() => finding() || cursor() !== null}
        placeholder={p.placeholder}
        flash={p.flash}
        api={(a) => (composer = a)}
      />
    </box>
  )
}
