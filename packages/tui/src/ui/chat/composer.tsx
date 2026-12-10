/**
 * the box a chat is written in (ui/chat/view.tsx). ⏎ sends: while the agent works it waits for the turn to end
 * (queued), or with [chat] followUp = "steer" it ends the turn and goes in at once; alt+⏎ does the other. shift+⏎ or
 * ctrl+j starts a new line. ↑ on the first line brings back earlier messages (↓ goes forward again, to what was being
 * written). ctrl+s puts what's written aside, or with nothing written picks one put aside. @ offers files and
 * sessions, # pull requests: ↑↓ choose, tab or ⏎ puts it in. ctrl+e takes the last queued message back to write
 * again. what's written stays when the screen moves on, and comes back with the chat.
 */
import type { KeyEvent, TextareaRenderable } from "@opentui/core"
import { useKeyboard } from "@opentui/solid"
import { createEffect, createSignal, For, on, onCleanup, Show } from "solid-js"
import type { SessionInfo } from "@arco/core"
import { loadUserConfig } from "@arco/core/platform/config"
import { keymap } from "@arco/core/platform/keybindings"
import { C } from "../theme.ts"
import { click } from "../mouse.ts"
import { isDetachKey } from "../terminal.ts"
import type { Chat } from "./state.ts"
import { historyOf, type Mention, mentionAt } from "./logic.ts"
import { drafts, loadStash, type Stashed, stashPush, stashTake } from "./stash.ts"

interface Candidate {
  kind: string
  label: string
  detail: string
  insert: string
}

/** what the view asks of the box. */
export interface ComposerApi {
  /** go on from one of the user's earlier messages: its text in the box, sent as an edit. */
  edit(item: string, n: number, text: string): void
  /** the text put in the box (a queued message taken back). */
  setText(text: string): void
}

/** the keys while writing in a chat, in a line (for the screen around it), as keybindings.json leaves them. */
export function chatWritingHint(): string {
  const k = (id: string, what: string) => {
    const keys = keymap().keysOf(id)
    return keys.length ? `${keys[0]!.replace("return", "⏎").replace(/\bup$/, "↑")} ${what}` : ""
  }
  return [
    "⏎ send (waits while it works)",
    k("chat.steer", "steer"),
    "shift+⏎ new line",
    "↑ earlier",
    "@ # mention",
    k("chat.stash", "put aside"),
    k("chat.find", "find"),
    k("chat.pick", "pick a message"),
    k("chat.toggleTools", "tools"),
    "ctrl+c stop",
    "esc done",
  ]
    .filter(Boolean)
    .join("  ")
}

export interface ComposerProps {
  chat: Chat
  session: () => SessionInfo | null
  /** the view is shown, nothing is open over it, and the agent isn't asking something. */
  active: () => boolean
  typing: () => boolean
  setTyping: (on: boolean) => void
  /** find or the message cursor has the keys. */
  blocked: () => boolean
  placeholder?: string
  flash: (text: string, error?: boolean) => void
  api: (a: ComposerApi) => void
}

const stop = (key: KeyEvent) => {
  key.preventDefault()
  key.stopPropagation()
}

export function Composer(p: ComposerProps) {
  let box: TextareaRenderable | undefined
  const [mention, setMention] = createSignal<Mention | null>(null)
  const [candidates, setCandidates] = createSignal<Candidate[]>([])
  const [pick, setPick] = createSignal(0)
  const [stash, setStash] = createSignal<Stashed[] | null>(null)
  const [stashAt, setStashAt] = createSignal(0)
  const [editing, setEditing] = createSignal<{ item: string; n: number; draft: string } | null>(null)
  /** ↑ is going back through earlier messages: how far, and what was being written before. */
  let hist: { i: number; draft: string } | null = null
  const steerByDefault = () => loadUserConfig().chat.followUp === "steer"

  const text = () => box?.plainText ?? ""
  const setText = (t: string) => {
    if (!box) return
    box.setText(t)
    box.cursorOffset = t.length
  }
  const working = () => p.session()?.status === "working"

  createEffect(() => {
    if (!box) return
    if (p.typing() && p.active() && !p.blocked() && !stash()) box.focus()
    else box.blur()
  })

  // what's written stays with its chat.
  createEffect(
    on(
      () => p.session()?.id ?? null,
      (sid, prev) => {
        if (prev && box) drafts.set(prev, box.plainText)
        hist = null
        setEditing(null)
        if (box) setText(sid ? (drafts.get(sid) ?? "") : "")
      },
    ),
  )
  onCleanup(() => {
    const sid = p.session()?.id
    if (sid && box) drafts.set(sid, box.plainText)
  })

  p.api({
    edit: (item, n, t) => {
      setEditing({ item, n, draft: text() })
      setText(t)
      p.setTyping(true)
    },
    setText: (t) => {
      setText(text().trim() ? `${text()}\n${t}` : t)
      p.setTyping(true)
    },
  })

  const send = (steer: boolean) => {
    const t = text().trim()
    if (!t) return
    const ed = editing()
    box!.clear()
    hist = null
    setMention(null)
    if (ed) {
      setEditing(null)
      void p.chat.rewind(ed.item, t).catch((e: any) => {
        p.flash(`edit: ${e?.message ?? e}`, true)
        setText(t)
      })
      return
    }
    void p.chat.send(t, steer).catch((e: any) => {
      p.flash(`send: ${e?.message ?? e}`, true)
      setText(t)
    })
  }

  // the mention at the cursor: what it can be, asked of the daemon as it's written.
  let asked = 0
  const lookMention = () => {
    const m = box ? mentionAt(box.plainText, box.cursorOffset) : null
    setMention(m)
    if (!m) return setCandidates([])
    const mine = ++asked
    setTimeout(() => {
      if (mine !== asked) return
      void p.chat.mentions(m.sigil, m.query).then(
        (list) => {
          if (mine !== asked) return
          setCandidates(list as Candidate[])
          setPick(0)
        },
        () => setCandidates([]),
      )
    }, 120)
  }
  const putMention = () => {
    const m = mention()
    const c = candidates()[pick()]
    if (!m || !c || !box) return
    const t = box.plainText
    const end = box.cursorOffset
    const next = `${t.slice(0, m.start)}${c.insert} ${t.slice(end)}`
    box.setText(next)
    box.cursorOffset = m.start + c.insert.length + 1
    setMention(null)
    setCandidates([])
  }
  const mentionOpen = () => Boolean(mention() && candidates().length)

  const openStash = () => {
    const list = loadStash()
    if (!list.length) return p.flash("Nothing put aside: ctrl+s with something written puts it aside.")
    setStash(list)
    setStashAt(0)
  }

  useKeyboard((pressed: KeyEvent) => {
    if (!p.active() || !p.typing() || p.blocked()) return
    // the key as the chat knows it, after keybindings.json; one moved away does nothing here now.
    const key = keymap().remap("chat", pressed) as KeyEvent | null
    if (!key) return
    // the list of what was put aside has the keys while it's open.
    const st = stash()
    if (st) {
      stop(key)
      if (key.name === "escape") return setStash(null)
      if (key.name === "up" || key.name === "k") return setStashAt((i) => Math.max(0, i - 1))
      if (key.name === "down" || key.name === "j") return setStashAt((i) => Math.min(st.length - 1, i + 1))
      if (key.name === "return") {
        const chosen = st[stashAt()]!
        stashTake(stashAt())
        setStash(null)
        setText(text().trim() ? `${text()}\n${chosen.text}` : chosen.text)
        return
      }
      if (key.name === "d" || key.name === "delete" || key.name === "x") {
        const left = stashTake(stashAt())
        if (!left.length) return setStash(null)
        setStash(left)
        setStashAt((i) => Math.min(i, left.length - 1))
      }
      return
    }
    if (mentionOpen()) {
      const enter = key.name === "return" && !key.shift && !key.meta && !key.option
      if (["up", "down", "tab", "escape"].includes(key.name) || enter) stop(key)
      if (key.name === "up") return setPick((i) => Math.max(0, i - 1))
      if (key.name === "down") return setPick((i) => Math.min(candidates().length - 1, i + 1))
      if (key.name === "tab" || enter) return putMention()
      if (key.name === "escape") {
        setMention(null)
        return setCandidates([])
      }
    }
    if (key.name === "escape" || isDetachKey(key)) {
      stop(key)
      const ed = editing()
      if (ed) {
        setEditing(null)
        setText(ed.draft)
        return
      }
      return p.setTyping(false)
    }
    // alt+⏎: the other of queue and steer.
    if (key.name === "return" && (key.meta || key.option)) {
      stop(key)
      return send(!steerByDefault())
    }
    if (key.ctrl && key.name === "s") {
      stop(key)
      const t = text().trim()
      if (!t) return openStash()
      stashPush(t)
      box!.clear()
      return p.flash("Put aside: ctrl+s with nothing written brings it back")
    }
    if (key.ctrl && key.name === "e") {
      const last = p.chat.queued().at(-1)
      if (!last) return
      stop(key)
      void p.chat.withdraw(last.id).then(
        (t) => setText(text().trim() ? `${text()}\n${t}` : t),
        (e: any) => p.flash(`edit: ${e?.message ?? e}`, true),
      )
      return
    }
    // ctrl+c stops the turn under way (with nothing written, as an agent's terminal would).
    if (key.ctrl && key.name === "c" && working() && !text()) {
      stop(key)
      void p.chat.interrupt()
      return
    }
    // ↑ on the first line: earlier messages; ↓ on the last, back towards what was being written.
    if ((key.name === "up" || key.name === "down") && !key.ctrl && !key.meta && !key.shift && box) {
      const lines = box.plainText.split("\n")
      const row = box.logicalCursor.row
      const list = historyOf(p.chat.items())
      if (key.name === "up" && row === 0 && (hist || !box.plainText.trim()) && list.length) {
        const i = hist ? hist.i + 1 : 0
        if (i >= list.length) return stop(key)
        hist = { i, draft: hist?.draft ?? box.plainText }
        stop(key)
        return setText(list[i]!)
      }
      if (key.name === "down" && hist && row === lines.length - 1) {
        stop(key)
        const i = hist.i - 1
        if (i < 0) {
          const d = hist.draft
          hist = null
          return setText(d)
        }
        hist = { ...hist, i }
        return setText(list[i]!)
      }
    }
  })

  const queued = () => p.chat.queued()

  return (
    <box flexDirection="column" flexShrink={0}>
      <Show when={mentionOpen()}>
        <box flexDirection="column" flexShrink={0} backgroundColor={C.panel} paddingLeft={1} paddingRight={1}>
          <For each={candidates()}>
            {(c, i) => (
              <box flexDirection="row" height={1} backgroundColor={i() === pick() ? C.panelAlt : undefined}>
                <text fg={i() === pick() ? C.accent : C.text} wrapMode="none">
                  {`${i() === pick() ? "›" : " "} ${c.label}`}
                </text>
                <text fg={C.faint} wrapMode="none">{`  ${c.detail === "file" ? "" : c.detail}`}</text>
              </box>
            )}
          </For>
          <text fg={C.faint} wrapMode="none">
            {"↑↓ choose  tab or ⏎ put it in  esc close"}
          </text>
        </box>
      </Show>
      <Show when={stash()}>
        {(list) => (
          <box flexDirection="column" flexShrink={0} backgroundColor={C.panel} paddingLeft={1} paddingRight={1}>
            <text fg={C.text}>{`put aside (${list().length})`}</text>
            <For each={list().slice(0, 8)}>
              {(s, i) => (
                <text fg={i() === stashAt() ? C.accent : C.dim} wrapMode="none">
                  {`${i() === stashAt() ? "›" : " "} ${s.text.replace(/\s+/g, " ").slice(0, 200)}`}
                </text>
              )}
            </For>
            <text fg={C.faint} wrapMode="none">
              {"↑↓ choose  ⏎ write it again  d throw away  esc close"}
            </text>
          </box>
        )}
      </Show>
      <Show when={queued().length && !editing()}>
        <text fg={C.faint} wrapMode="none" paddingLeft={1}>
          {`⧗ ${queued().length} queued for after this turn · ctrl+e write the last one again · ctrl+↑ pick one to send now or take back`}
        </text>
      </Show>
      <Show when={editing()}>
        {(e) => (
          <text fg={C.yellow} wrapMode="none" paddingLeft={1}>
            {`editing #${e().n}: ⏎ goes on from there (what came after is set aside) · esc keeps it as it was`}
          </text>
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
          onSubmit={() => send(steerByDefault())}
          onContentChange={() => {
            // written over: no longer going back through earlier messages.
            if (hist && box) {
              const list = historyOf(p.chat.items())
              if (box.plainText !== list[hist.i]) hist = null
            }
            lookMention()
          }}
          onCursorChange={lookMention}
        />
      </box>
    </box>
  )
}
