/**
 * the Agent tab: arco's own arco agent, in arco's chat (ui/chat/view.tsx). the arco agent is one of your agents (the
 * "arco agent" profile in Settings, or w here: any agent, account, model and effort, changed mid-conversation) with
 * tools for running arco: it starts sessions in your projects, watches and steers them, says what's going on, and
 * hears when the sessions it started finish or need you. each project has its own, in its dashboard.
 *
 * ⏎ writes to it (esc stops writing); w what it runs on; o opens the session it started last; n a new conversation;
 * s stops it.
 */
import type { KeyEvent } from "@opentui/core"
import { useKeyboard, useTerminalDimensions } from "@opentui/solid"
import { createSignal, onCleanup, onMount, Show } from "solid-js"
import { type ArcoClient, loadSettings, type SessionInfo } from "@arco/core"
import { C } from "../ui/theme.ts"
import { FramedCard } from "../ui/card.tsx"
import { fitHints } from "../ui/meters.ts"
import type { Renderer } from "../ui/terminal.ts"
import { ChatView } from "../ui/chat/view.tsx"
import { CHAT_WRITING_HINT } from "../ui/chat/composer.tsx"
import { ModelPicker } from "../ui/chat/picker.tsx"
import { HomeHeader, TAB_KEYS, tabKey, type HomeTab } from "./tabs.tsx"

export function AgentTab(props: {
  client: ArcoClient
  renderer: Renderer
  tab: HomeTab
  onTab: (t: HomeTab) => void
  /** a session the arco agent started: its project's dashboard, on it. */
  onOpenSession: (id: string) => void
  onBack: () => void
  onQuit: () => void
  /** start writing at once (arco agent in a terminal). */
  typing?: boolean
}) {
  const dims = useTerminalDimensions()
  const [session, setSession] = createSignal<SessionInfo | null>(null)
  const [loaded, setLoaded] = createSignal(false)
  const [typing, setTyping] = createSignal(Boolean(props.typing))
  const [picking, setPicking] = createSignal(false)
  const [busy, setBusy] = createSignal<string | null>(null)
  const [toast, setToast] = createSignal<{ text: string; error?: boolean } | null>(null)
  const flash = (text: string, error = false) => {
    setToast({ text, error })
    setTimeout(() => setToast((x) => (x?.text === text ? null : x)), 4500)
  }

  const offs: (() => void)[] = []
  onMount(async () => {
    try {
      await props.client.request("subscribe")
      // there always is one: a chat costs nothing until it's written to. starting it gives the one there is, or a
      // new one in place of an arco agent from before its chat.
      setSession(await props.client.request("agent.start", { project: null }))
    } catch (e: any) {
      flash(`arco agent: ${e?.message ?? e}${e?.next ? `  (${e.next})` : ""}`, true)
    }
    setLoaded(true)
    offs.push(
      props.client.on("session.updated", (s: SessionInfo) => {
        if (s.id === session()?.id) setSession(s)
        else if (s.meta.orchestrator === true && !s.meta.project && s.createdAt > (session()?.createdAt ?? 0))
          setSession(s)
      }),
    )
  })
  onCleanup(() => {
    for (const off of offs) off()
  })

  const start = (fresh: boolean) => {
    if (busy()) return
    setBusy(fresh ? "starting a new conversation…" : "starting the arco agent…")
    void props.client
      .request("agent.start", { project: null, fresh })
      .then(
        (s: SessionInfo) => {
          setSession(s)
          if (fresh) flash("A new conversation with the arco agent")
          setTyping(true)
        },
        (e: any) => flash(`arco agent: ${e?.message ?? e}${e?.next ? `  (${e.next})` : ""}`, true),
      )
      .finally(() => setBusy(null))
  }

  useKeyboard((key: KeyEvent) => {
    if (props.tab !== "agent" || picking()) return
    if (typing()) return // the chat has the keys; esc gives them back
    key.stopPropagation()
    key.preventDefault()
    if (key.ctrl && key.name === "c") return props.onQuit()
    if (tabKey(key, props.tab, props.onTab)) return
    const s = session()
    switch (key.name) {
      case "return":
      case "i":
        return s ? setTyping(true) : start(false)
      case "w":
      case "m":
        return s ? setPicking(true) : undefined
      case "n":
        return start(true)
      case "o": {
        const last = s ? lastStarted() : null
        return last ? props.onOpenSession(last) : flash("The arco agent hasn't started a session yet.")
      }
      case "s":
        if (!s || s.status === "stopped") return
        return void props.client.request("session.stop", { id: s.id }).then(
          () => flash("Stopped the arco agent; writing to it starts it again where it was"),
          (e: any) => flash(`stop: ${e?.message ?? e}`, true),
        )
      case "escape":
        return props.onBack()
      case "q":
        return props.onQuit()
    }
  })
  /** the session it started last (read from its chat as the view keeps it). */
  let lastStarted = (): string | null => null

  const profile = () => {
    const p = loadSettings().profiles.agent
    return [p.agent ?? "your default agent", p.account, p.model].filter(Boolean).join(" · ")
  }
  const hints = () =>
    typing()
      ? CHAT_WRITING_HINT
      : `⏎ write  w agent & model  o open its last session  n new conversation  s stop  ${TAB_KEYS}  esc back  q quit`

  return (
    <box flexDirection="column" width="100%" height="100%" backgroundColor={C.bg}>
      <HomeHeader onTab={props.onTab} tab="agent" right={busy() ?? (typing() ? "writing to the arco agent" : "")} />
      <FramedCard
        width={dims().width}
        height={Math.max(6, dims().height - 2)}
        title={[
          { text: "arco agent", fg: C.text },
          { text: "  runs arco for you, in all your projects", fg: C.faint },
        ]}
        right={typing() ? [{ text: " WRITING ", fg: C.bg, bg: C.green }] : []}
        accent={typing()}
        grow
        pad={0}
      >
        <Show when={session()} fallback={<text fg={C.dim}>{loaded() ? "  ⏎ starts the arco agent" : "  …"}</text>}>
          <ChatView
            client={props.client}
            renderer={props.renderer}
            session={session}
            active={() => props.tab === "agent" && !picking()}
            typing={typing}
            setTyping={setTyping}
            onOpen={props.onOpenSession}
            flash={flash}
            placeholder="ask the arco agent: start work in a project, what's going on, review or merge a session…"
            empty={() => [
              "The arco agent runs arco for you, in a chat.",
              "",
              'Ask it to start work in your projects ("fix the flaky login test in web, with codex"), what\'s going on, or to review, hand off or merge a session. It starts sessions, watches them, and hears when the ones it started finish or need you, so it can tell you. Open one from here (o, or click it).',
              "",
              `It runs on ${profile()}; w changes the agent, account, model or effort, mid-conversation too. It asks you before merging, stopping or anything else that can't be undone.`,
            ]}
            onStartedChange={(f) => (lastStarted = f)}
          />
        </Show>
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
      <Show when={picking() && session()}>
        <ModelPicker client={props.client} session={session()!} onClose={() => setPicking(false)} flash={flash} />
      </Show>
    </box>
  )
}
