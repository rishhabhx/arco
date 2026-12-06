/**
 * the Agent tab: the arco agent's chat, in a terminal embedded in the tab. the arco agent is one of your agents (the
 * "arco agent" profile in Settings) with tools for running arco: it starts sessions in your projects, watches and
 * steers them, says what's going on, and hears when the sessions it started finish or need you.
 *
 * ⏎ starts it, or types into it; Ctrl+] goes back to the tab's keys. n starts a new conversation; s stops it.
 */
import { type BoxRenderable, EmbeddedTerminalRenderable, type KeyEvent } from "@opentui/core"
import { useKeyboard, useTerminalDimensions } from "@opentui/solid"
import { createEffect, createMemo, createSignal, on, onCleanup, onMount, Show } from "solid-js"
import { ADAPTERS, type ArcoClient, type Attachment, loadSettings, ReplyFilter, type SessionInfo } from "@arco/core"
import { AGENT_COLOR, C } from "../ui/theme.ts"
import { FramedCard, type Seg } from "../ui/card.tsx"
import { fitHints } from "../ui/meters.ts"
import { paletteSequences } from "../ui/palette.ts"
import { isDetachKey, type Renderer } from "../ui/terminal.ts"
import { click } from "../ui/mouse.ts"
import { HomeHeader, TAB_KEYS, tabKey, type HomeTab } from "./tabs.tsx"

const LIVE = ["starting", "working", "waiting"]

export function AgentTab(props: {
  client: ArcoClient
  renderer: Renderer
  tab: HomeTab
  onTab: (t: HomeTab) => void
  onBack: () => void
  onQuit: () => void
}) {
  const dims = useTerminalDimensions()
  const [session, setSession] = createSignal<SessionInfo | null>(null)
  const [loaded, setLoaded] = createSignal(false)
  const [typing, setTyping] = createSignal(false)
  const [busy, setBusy] = createSignal<string | null>(null)
  const [toast, setToast] = createSignal<{ text: string; error?: boolean } | null>(null)
  const flash = (text: string, error = false) => {
    setToast({ text, error })
    setTimeout(() => setToast((x) => (x?.text === text ? null : x)), 4500)
  }
  /** the terminal's size: the tab, less the header, the footer and the card's border. */
  const size = () => ({ cols: Math.max(20, dims().width - 4), rows: Math.max(5, dims().height - 4) })

  let host: BoxRenderable | undefined
  let term: EmbeddedTerminalRenderable | null = null
  let att: Attachment | null = null
  let seq = 0
  const teardown = () => {
    seq++
    if (att) void att.detach()
    att = null
    if (term) {
      host?.remove(term)
      term.destroy()
    }
    term = null
  }
  const attachTo = async (s: SessionInfo) => {
    teardown()
    const mine = seq
    if (!host) return
    const replies = new ReplyFilter()
    const t = new EmbeddedTerminalRenderable(props.renderer, {
      id: `agent-${s.id}-${mine}`,
      cols: s.cols,
      rows: s.rows,
      width: s.cols,
      height: s.rows,
      maxScrollback: 256 * 1024,
      onData: (d, source) => {
        if (!typing() || !att) return
        if (source !== "response" || !att.answersQueries) return att.write(d)
        const kept = replies.filter(d).data
        if (kept.length) att.write(kept)
      },
      onMouseDown: () => enter(),
    })
    host.add(t)
    term = t
    void props.renderer.getPalette({ size: 16, timeout: 1500 }).then(
      (colors) => t.write(paletteSequences(colors)),
      () => {},
    )
    try {
      const a = await props.client.attach(s.id, {
        ...size(),
        interactive: true,
        claim: false,
        onData: (d) => {
          replies.noteOutput(d)
          t.write(d)
        },
      })
      if (mine !== seq) return void a.detach()
      att = a
    } catch (e: any) {
      t.write(`\r\n[arco] could not attach: ${e?.message ?? e}\r\n`)
    }
  }
  onCleanup(teardown)

  const offs: (() => void)[] = []
  onMount(async () => {
    try {
      await props.client.request("subscribe")
      setSession(await props.client.request("agent.get"))
    } catch (e: any) {
      flash(`arco agent: ${e?.message ?? e}`, true)
    }
    setLoaded(true)
    offs.push(
      props.client.on("session.updated", (s: SessionInfo) => {
        if (s.id === session()?.id || (s.meta.orchestrator === true && s.id !== session()?.id)) setSession(s)
      }),
    )
  })
  onCleanup(() => {
    for (const off of offs) off()
  })
  // a new arco agent (or the first): its terminal. only a new id re-attaches; the session changes all the time.
  const sessionId = createMemo(() => session()?.id ?? null)
  createEffect(
    on(sessionId, (id) => {
      const s = session()
      if (id && s) void attachTo(s)
    }),
  )
  // the emulator follows the session's size; the tab's size is what it asks for while typing.
  createEffect(() => {
    const s = session()
    if (term && s && (term.width !== s.cols || term.height !== s.rows)) {
      term.width = s.cols
      term.height = s.rows
    }
  })
  createEffect(
    on(size, (z) => {
      if (typing()) att?.resize(z.cols, z.rows, true)
    }),
  )

  const live = () => LIVE.includes(session()?.status ?? "")
  const enter = () => {
    if (!term || !live()) return
    setTyping(true)
    term.focus()
    att?.claim(size().cols, size().rows)
  }
  const leave = () => {
    setTyping(false)
    term?.blur()
  }
  const start = (fresh: boolean) => {
    if (busy()) return
    setBusy(fresh ? "starting a new conversation…" : "starting the arco agent…")
    void props.client
      .request("agent.start", { fresh, ...size() })
      .then(
        (s: SessionInfo) => {
          setSession(s)
          flash(
            fresh
              ? "A new conversation with the arco agent"
              : `The arco agent runs on ${s.agent}${s.accountId ? ` (${s.accountId})` : ""}`,
          )
          setTimeout(enter, 300)
        },
        (e: any) => flash(`arco agent: ${e?.message ?? e}${e?.next ? `  (${e.next})` : ""}`, true),
      )
      .finally(() => setBusy(null))
  }

  useKeyboard((key: KeyEvent) => {
    if (props.tab !== "agent") return
    if (typing()) {
      if (isDetachKey(key)) {
        leave()
        key.stopPropagation()
      }
      return // everything else goes to the agent
    }
    key.stopPropagation()
    key.preventDefault()
    if (key.ctrl && key.name === "c") return props.onQuit()
    if (tabKey(key, props.tab, props.onTab)) return
    switch (key.name) {
      case "return":
      case "i":
        return live() ? enter() : start(false)
      case "n":
        return start(true)
      case "s": {
        const s = session()
        if (!s || !live()) return
        return void props.client.request("session.stop", { id: s.id }).then(
          () => flash("Stopping the arco agent; ⏎ resumes its conversation"),
          (e: any) => flash(`stop: ${e?.message ?? e}`, true),
        )
      }
      case "escape":
        return props.onBack()
      case "q":
        return props.onQuit()
    }
  })

  const title = (): Seg[] => {
    const s = session()
    if (!s) return [{ text: "arco agent", fg: C.text }]
    const model = typeof s.meta.model === "string" ? ` · ${s.meta.model}` : ""
    return [
      { text: "arco agent", fg: C.text },
      { text: `  ${ADAPTERS[s.agent].label}`, fg: AGENT_COLOR[s.agent] ?? C.text },
      { text: `${s.accountId ? ` · ${s.accountId}` : ""}${model}  ${s.status}`, fg: C.faint },
      { text: `  ${s.id}`, fg: C.faint },
    ]
  }
  const profile = () => {
    const p = loadSettings().profiles.agent
    return [p.agent ?? "your default agent", p.account, p.model].filter(Boolean).join(" · ")
  }
  const hints = () =>
    typing()
      ? "Ctrl+] back to the tab"
      : session()
        ? `${live() ? "⏎ type" : "⏎ resume"}  n new conversation  ${live() ? "s stop  " : ""}${TAB_KEYS}  esc back  q quit`
        : `⏎ start the arco agent  ${TAB_KEYS}  esc back  q quit`

  return (
    <box flexDirection="column" width="100%" height="100%" backgroundColor={C.bg}>
      <HomeHeader onTab={props.onTab} tab="agent" right={busy() ?? (typing() ? "typing into the arco agent" : "")} />
      <FramedCard
        width={dims().width}
        title={title()}
        right={typing() ? [{ text: " TYPING ", fg: C.bg, bg: C.green }] : []}
        hint={typing() ? "Ctrl+] back" : ""}
        accent={typing()}
        grow
        pad={0}
      >
        <Show when={loaded() && !session()}>
          <box flexDirection="column" paddingLeft={2} paddingTop={1} flexShrink={0} {...click(() => start(false))}>
            <text fg={C.text}>The arco agent runs arco for you, in a chat.</text>
            <text fg={C.dim}> </text>
            <text fg={C.dim}>
              Ask it to start work in your projects ("fix the flaky login test in web, with codex"),
            </text>
            <text fg={C.dim}>
              what's going on, or to review, hand off or merge a session. It starts sessions, watches
            </text>
            <text fg={C.dim}>them, and hears when the ones it started finish or need you, so it can tell you.</text>
            <text fg={C.dim}> </text>
            <text fg={C.dim}>{`It runs on ${profile()} (Settings, the arco agent row), with arco's tools.`}</text>
            <text fg={C.dim}>It asks you before merging, stopping or anything else that can't be undone.</text>
            <text fg={C.dim}> </text>
            <text fg={C.accent}>⏎ start it (or click here)</text>
          </box>
        </Show>
        <box
          ref={(r: BoxRenderable) => {
            host = r
            const s = session()
            if (s && !term) void attachTo(s)
          }}
          flexGrow={1}
          overflow="hidden"
          backgroundColor={C.bg}
          paddingLeft={1}
          paddingRight={1}
        />
      </FramedCard>
      <box height={1} flexDirection="row" backgroundColor={C.panelAlt} paddingLeft={1}>
        <Show
          when={toast()}
          fallback={
            <text fg={C.dim} wrapMode="none">
              {fitHints(hints(), dims().width - 2, 1)}
            </text>
          }
        >
          <text fg={toast()!.error ? C.red : C.green}>{toast()!.text}</text>
        </Show>
      </box>
    </box>
  )
}
