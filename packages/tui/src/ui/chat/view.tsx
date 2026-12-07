/**
 * a chat drawn by arco (daemon/chat.ts), for the arco agent in the Agent tab and in a project's dashboard: what it
 * runs on (the agent, model, effort, account and whom that's signed in as, and how much of its limits is used), the
 * conversation (the user's messages, the replies as they're written, thinking, tool calls, what it asked and was
 * told, where it moved to another agent or model, and the sessions it started, each with how it's doing), and a box
 * to write in. ⏎ sends, shift+⏎ (or ctrl+j) starts a new line, esc (or ctrl+]) leaves the box. when the agent asks whether
 * something may run, y allows it, a allows it from now on, n says no.
 */
import { type KeyEvent, RGBA, SyntaxStyle, type TextareaRenderable } from "@opentui/core"
import { useKeyboard } from "@opentui/solid"
import { createEffect, createSignal, For, Match, on, onCleanup, onMount, Show, Switch } from "solid-js"
import { ADAPTERS, type AccountProbe, type ArcoClient, type SessionInfo } from "@arco/core"
import type { ChatItem } from "@arco/core/chat/types"
import { AGENT_COLOR, C, SPIN, statusLook } from "../theme.ts"
import { click } from "../mouse.ts"
import { isDetachKey, type Renderer } from "../terminal.ts"
import { createChat } from "./state.ts"

type Of<K extends ChatItem["kind"]> = Extract<ChatItem, { kind: K }>

const seconds = (ms: number) => (ms < 60_000 ? `${Math.max(1, Math.round(ms / 1000))}s` : `${Math.round(ms / 60_000)}m`)
const count = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(n))

export interface ChatViewProps {
  client: ArcoClient
  renderer: Renderer
  session: () => SessionInfo | null
  /** this view has the keys: it's shown, and nothing is open over it. */
  active: () => boolean
  /** the box to write in has the keys. */
  typing: () => boolean
  setTyping: (on: boolean) => void
  /** open a session the chat started (its terminal). */
  onOpen: (id: string) => void
  flash: (text: string, error?: boolean) => void
  /** said in the box before anything's written. */
  placeholder?: string
  /** what's said while the chat is empty. */
  empty?: () => string[]
  /** given a way to ask for the session the chat started last (o opens it). */
  onStartedChange?: (last: () => string | null) => void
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

  let box: TextareaRenderable | undefined
  const pending = () => chat.pending()
  const working = () => p.session()?.status === "working"
  // the box has the keys while writing, unless the agent is asking something: then y, a and n answer it.
  createEffect(() => {
    if (!box) return
    if (p.typing() && p.active() && !pending()) box.focus()
    else box.blur()
  })

  const submit = () => {
    const text = box?.plainText.trim() ?? ""
    if (!text) return
    box!.clear()
    void chat.send(text).catch((e: any) => p.flash(`send: ${e?.message ?? e}`, true))
  }
  const answer = (allow: boolean, always = false) => {
    const a = pending()
    if (!a) return
    void chat.answer(a.id, allow, always).catch((e: any) => p.flash(`answer: ${e?.message ?? e}`, true))
  }
  p.onStartedChange?.(() => chat.sessions().at(-1) ?? null)

  useKeyboard((key: KeyEvent) => {
    if (!p.active()) return
    if (pending()) {
      if (key.name === "y") return answer(true)
      if (key.name === "a" && pending()!.canAlways) return answer(true, true)
      if (key.name === "n") return answer(false)
    }
    if (!p.typing()) return
    // esc, or ctrl+] as from an agent's terminal.
    if (key.name === "escape" || isDetachKey(key)) {
      key.stopPropagation()
      return p.setTyping(false)
    }
    // ctrl+c stops the turn under way (with nothing written, as an agent's terminal would).
    if (key.ctrl && key.name === "c" && working() && !box?.plainText) {
      key.stopPropagation()
      void chat.interrupt()
    }
  })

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

  const Assistant = (q: { it: Of<"assistant">; head: boolean }) => (
    <box flexDirection="column" flexShrink={0}>
      <Show when={q.head}>
        <text wrapMode="none">
          <span style={{ fg: AGENT_COLOR[q.it.agent] ?? C.text }}>{`◆ ${ADAPTERS[q.it.agent].label}`}</span>
          <span style={{ fg: C.faint }}>{q.it.model ? ` · ${q.it.model}` : ""}</span>
        </text>
      </Show>
      <box paddingLeft={2} flexShrink={0}>
        <markdown content={q.it.text} syntaxStyle={syntax} streaming={q.it.streaming} conceal />
      </box>
    </box>
  )

  const Tool = (q: { it: Of<"tool"> }) => {
    const glyph = () => (q.it.status === "running" ? SPIN[tick() % SPIN.length]! : q.it.status === "done" ? "✓" : "✗")
    const color = () => (q.it.status === "running" ? C.cyan : q.it.status === "done" ? C.green : C.red)
    return (
      <box flexDirection="column" paddingLeft={2} flexShrink={0}>
        <text wrapMode="none">
          <span style={{ fg: color() }}>{`${glyph()} `}</span>
          <span style={{ fg: C.dim }}>{q.it.name.replace(/^mcp__(\w+?)__/, "$1 · ")}</span>
          <span style={{ fg: C.faint }}>{q.it.title ? `  ${q.it.title}` : ""}</span>
        </text>
        <Show when={q.it.status === "failed" && q.it.output}>
          <text fg={C.faint} wrapMode="word" paddingLeft={2}>
            {q.it.output!.split("\n").slice(-3).join("\n")}
          </text>
        </Show>
      </box>
    )
  }

  const Started = (q: { it: Of<"notice"> }) => {
    const s = () => (q.it.session ? chat.started(q.it.session) : undefined)
    const look = () => (s() ? statusLook(s()!, tick()) : null)
    return (
      <box
        flexDirection="row"
        flexShrink={0}
        paddingLeft={2}
        backgroundColor={C.panel}
        {...click(() => q.it.session && p.onOpen(q.it.session))}
      >
        <text wrapMode="none">
          <span style={{ fg: C.accent }}>{"▣ "}</span>
          <span style={{ fg: C.text }}>{q.it.text}</span>
          <span style={{ fg: look()?.color ?? C.faint }}>{look() ? `   ${look()!.glyph} ${look()!.label}` : ""}</span>
          <span style={{ fg: C.faint }}>{"   open ›"}</span>
        </text>
      </box>
    )
  }

  /** a reply says who wrote it when the one before wasn't the same agent's and model's reply. */
  const headed = (i: number) => {
    const it = chat.items()[i] as Of<"assistant">
    for (let j = i - 1; j >= 0; j--) {
      const prev = chat.items()[j]!
      if (prev.kind === "tool" || prev.kind === "thinking" || prev.kind === "approval") continue
      return !(prev.kind === "assistant" && prev.agent === it.agent && prev.model === it.model)
    }
    return true
  }

  let scroll: any
  // a chat opened, or switched to: its end.
  createEffect(
    on(chat.loaded, (l) => {
      if (l) setTimeout(() => scroll?.scrollTo?.({ x: 0, y: 1e9 }), 30)
    }),
  )

  return (
    <box flexDirection="column" flexGrow={1} flexShrink={1} minHeight={0} overflow="hidden">
      <box flexDirection="row" height={1} flexShrink={0} paddingLeft={1}>
        <text wrapMode="none" flexGrow={1}>
          <For each={target()}>{(seg) => <span style={{ fg: seg.fg }}>{seg.text}</span>}</For>
        </text>
        <text fg={C.faint} wrapMode="none">
          {"w switch "}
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
        <For each={chat.items()}>
          {(it, i) => (
            <Switch>
              <Match when={it.kind === "user"}>
                <box flexDirection="row" flexShrink={0} marginTop={1} backgroundColor={C.panelAlt} paddingLeft={1}>
                  <text fg={C.accent}>{"› "}</text>
                  <text fg={C.text} wrapMode="word" flexShrink={1}>
                    {(it as Of<"user">).text}
                  </text>
                </box>
              </Match>
              <Match when={it.kind === "assistant"}>
                <Assistant it={it as Of<"assistant">} head={headed(i())} />
              </Match>
              <Match when={it.kind === "thinking"}>
                <text fg={C.faint} wrapMode="word" paddingLeft={2} flexShrink={0}>
                  {`∴ ${(it as Of<"thinking">).streaming ? ((it as Of<"thinking">).text.split("\n").filter(Boolean).at(-1) ?? "thinking…") : ((it as Of<"thinking">).text.split("\n").find(Boolean) ?? "thought")}`.slice(
                    0,
                    300,
                  )}
                </text>
              </Match>
              <Match when={it.kind === "tool"}>
                <Tool it={it as Of<"tool">} />
              </Match>
              <Match when={it.kind === "approval"}>
                {(() => {
                  const a = it as Of<"approval">
                  const word = () =>
                    a.status === "pending" ? "asks to run" : a.status === "allowed" ? "allowed:" : "refused:"
                  return (
                    <text wrapMode="word" paddingLeft={2} flexShrink={0}>
                      <span
                        style={{ fg: a.status === "pending" ? C.yellow : a.status === "allowed" ? C.green : C.red }}
                      >
                        {a.status === "pending" ? "? " : a.status === "allowed" ? "✓ " : "✗ "}
                      </span>
                      <span style={{ fg: C.dim }}>{`${word()} ${a.tool}`}</span>
                      <span style={{ fg: C.faint }}>{`  ${a.detail}`}</span>
                    </text>
                  )
                })()}
              </Match>
              <Match when={it.kind === "notice" && (it as Of<"notice">).tone === "session"}>
                <Started it={it as Of<"notice">} />
              </Match>
              <Match when={it.kind === "notice" && (it as Of<"notice">).tone === "switch"}>
                <text fg={C.accent} wrapMode="none" marginTop={1} flexShrink={0}>
                  {`── ${(it as Of<"notice">).text} ──`}
                </text>
              </Match>
              <Match when={it.kind === "notice"}>
                <text
                  fg={(it as Of<"notice">).tone === "error" ? C.red : C.dim}
                  wrapMode="word"
                  marginTop={(it as Of<"notice">).tone === "info" ? 1 : 0}
                  flexShrink={0}
                >
                  {`${(it as Of<"notice">).tone === "error" ? "✗" : "◇ arco:"} ${(it as Of<"notice">).text}`}
                </text>
              </Match>
              <Match when={it.kind === "turn"}>
                {(() => {
                  const t = it as Of<"turn">
                  const parts = [
                    t.end === "completed" ? null : t.end,
                    seconds(t.durationMs),
                    t.tokens
                      ? `${count(t.tokens.input)} in${t.tokens.cached ? ` (${count(t.tokens.cached)} cached)` : ""} · ${count(t.tokens.output)} out`
                      : null,
                    t.costUSD ? `$${t.costUSD.toFixed(2)}` : null,
                  ].filter(Boolean)
                  return (
                    <text
                      fg={t.end === "completed" ? C.faint : C.yellow}
                      wrapMode="none"
                      paddingLeft={2}
                      flexShrink={0}
                    >
                      {`· ${parts.join(" · ")}`}
                    </text>
                  )
                })()}
              </Match>
            </Switch>
          )}
        </For>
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
      <box
        flexDirection="row"
        flexShrink={0}
        border={["top"]}
        borderColor={p.typing() ? C.accent : C.border}
        {...click(() => p.setTyping(true))}
      >
        <text fg={p.typing() ? C.accent : C.faint}>{"› "}</text>
        <textarea
          ref={(r: TextareaRenderable) => (box = r)}
          flexGrow={1}
          minHeight={1}
          maxHeight={6}
          placeholder={p.placeholder ?? "write to the agent"}
          placeholderColor={C.faint}
          textColor={C.text}
          focusedTextColor={C.text}
          backgroundColor={C.bg}
          focusedBackgroundColor={C.bg}
          wrapMode="word"
          keyBindings={[
            { name: "return", action: "submit" },
            { name: "return", shift: true, action: "newline" },
            { name: "j", ctrl: true, action: "newline" },
          ]}
          onSubmit={submit}
        />
      </box>
    </box>
  )
}
