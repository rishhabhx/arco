/**
 * a chat's rows as arco draws them (ui/chat/view.tsx): the user's messages (dim while they wait for the turn under way,
 * and set aside after an edit), the replies as they're written (only the block still being written is drawn again),
 * thinking, tool calls (several in a row fold into one line), what the agent asked and was told, where the chat moved,
 * the sessions it started, and each turn's cost. a row the cursor is on, or that find landed on, is marked.
 */
import type { SyntaxStyle } from "@opentui/core"
import { For, Match, Show, Switch } from "solid-js"
import { ADAPTERS, type SessionInfo } from "@arco/core"
import type { ChatItem } from "@arco/core/chat/types"
import { AGENT_COLOR, C, SPIN, statusLook } from "../theme.ts"
import { click } from "../mouse.ts"
import { type Row, splitBlocks } from "./logic.ts"

type Of<K extends ChatItem["kind"]> = Extract<ChatItem, { kind: K }>

const seconds = (ms: number) => (ms < 60_000 ? `${Math.max(1, Math.round(ms / 1000))}s` : `${Math.round(ms / 60_000)}m`)
const count = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(n))
const shortName = (n: string) => n.replace(/^mcp__(\w+?)__/, "$1 · ")

/** how a row is marked: the message cursor is on it, find landed on it, or it mentions what find looks for. */
export type Mark = "cursor" | "found" | "hit" | null

export const markBg = (m: Mark) => (m === "cursor" ? C.panelAlt : m === "found" ? "#3a2f00" : undefined)

export interface RowProps {
  /** the row at this place in the chat (kept by place, so drawing goes on as rows are worked out again). */
  row: () => Row
  items: () => readonly ChatItem[]
  tick: () => number
  syntax: SyntaxStyle
  mark: () => Mark
  /** a reply is headed with who wrote it. */
  headed: (index: number) => boolean
  started: (sid: string) => SessionInfo | undefined
  onOpen: (sid: string) => void
  onToggle: (groupId: string) => void
}

/** a reply: settled blocks drawn once, the one being written drawn as it grows. */
function Reply(q: { it: Of<"assistant">; head: boolean; syntax: SyntaxStyle }) {
  const blocks = () => splitBlocks(q.it.text)
  return (
    <box flexDirection="column" flexShrink={0}>
      <Show when={q.head}>
        <text wrapMode="none">
          <span style={{ fg: AGENT_COLOR[q.it.agent] ?? C.text }}>{`◆ ${ADAPTERS[q.it.agent].label}`}</span>
          <span style={{ fg: C.faint }}>{q.it.model ? ` · ${q.it.model}` : ""}</span>
        </text>
      </Show>
      <box paddingLeft={2} flexShrink={0} flexDirection="column">
        <For each={blocks()}>
          {(b, i) => (
            <markdown
              content={b}
              syntaxStyle={q.syntax}
              streaming={q.it.streaming && i() === blocks().length - 1}
              conceal
            />
          )}
        </For>
      </box>
    </box>
  )
}

function Tool(q: { it: Of<"tool">; tick: () => number }) {
  const glyph = () => (q.it.status === "running" ? SPIN[q.tick() % SPIN.length]! : q.it.status === "done" ? "✓" : "✗")
  const color = () => (q.it.status === "running" ? C.cyan : q.it.status === "done" ? C.green : C.red)
  return (
    <box flexDirection="column" paddingLeft={2} flexShrink={0}>
      <text wrapMode="none">
        <span style={{ fg: color() }}>{`${glyph()} `}</span>
        <span style={{ fg: C.dim }}>{shortName(q.it.name)}</span>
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

/** several tool calls in a row, in one line: how many, which, what the last one does; ⏎ or a click opens it. */
function Group(q: { row: Extract<Row, { type: "group" }>; tick: () => number; onToggle: (id: string) => void }) {
  const n = () => q.row.names.reduce((a, x) => a + x.times, 0)
  const names = () => q.row.names.map((x) => (x.times > 1 ? `${x.name} ×${x.times}` : x.name)).join(", ")
  const glyph = () => (q.row.running ? SPIN[q.tick() % SPIN.length]! : q.row.failed ? "✗" : "✓")
  const color = () => (q.row.running ? C.cyan : q.row.failed ? C.red : C.green)
  return (
    <box paddingLeft={2} flexShrink={0} {...click(() => q.onToggle(q.row.id))}>
      <text wrapMode="none">
        <span style={{ fg: color() }}>{`${glyph()} `}</span>
        <span style={{ fg: C.dim }}>{`${n()} tool calls`}</span>
        <span style={{ fg: C.faint }}>{`  ${names()}${q.row.failed ? ` · ${q.row.failed} failed` : ""}`}</span>
        <span style={{ fg: C.faint }}>{`  ${q.row.running ? "now" : "last"}: ${q.row.last}`}</span>
        <span style={{ fg: C.faint }}>{"  ▸"}</span>
      </text>
    </box>
  )
}

function Started(q: {
  it: Of<"notice">
  tick: () => number
  started: RowProps["started"]
  onOpen: RowProps["onOpen"]
}) {
  const s = () => (q.it.session ? q.started(q.it.session) : undefined)
  const look = () => (s() ? statusLook(s()!, q.tick()) : null)
  return (
    <box
      flexDirection="row"
      flexShrink={0}
      paddingLeft={2}
      backgroundColor={C.panel}
      {...click(() => q.it.session && q.onOpen(q.it.session))}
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

/** one row of the chat, in a box find and the message cursor can scroll to (chat-row-<id>). */
export function ChatRow(p: RowProps) {
  const it = () => (p.row().type === "item" ? p.items()[(p.row() as Extract<Row, { type: "item" }>).index]! : null)
  const id = () => (p.row().type === "group" ? (p.row() as Extract<Row, { type: "group" }>).id : it()!.id)
  const of = <K extends ChatItem["kind"]>(k: K) => (it()?.kind === k ? (it() as Of<K>) : null)
  const user = () => of("user")
  const ask = () => of("approval")
  const askColor = () => (ask()?.status === "pending" ? C.yellow : ask()?.status === "allowed" ? C.green : C.red)
  const askGlyph = () => (ask()?.status === "pending" ? "? " : ask()?.status === "allowed" ? "✓ " : "✗ ")
  const askWord = () =>
    `${ask()?.status === "pending" ? "asks to run" : ask()?.status === "allowed" ? "allowed:" : "refused:"} ${ask()?.tool ?? ""}`
  const thought = () => {
    const t = of("thinking")
    if (!t) return ""
    const lines = t.text.split(String.fromCharCode(10))
    const line = t.streaming ? (lines.filter(Boolean).at(-1) ?? "thinking…") : (lines.find(Boolean) ?? "thought")
    return `∴ ${line}`.slice(0, 300)
  }
  const turnEnd = () => of("turn")?.end ?? "completed"
  const turnLine = () => {
    const t = of("turn")
    if (!t) return ""
    const parts = [
      t.end === "completed" ? null : t.end,
      seconds(t.durationMs),
      t.tokens
        ? `${count(t.tokens.input)} in${t.tokens.cached ? ` (${count(t.tokens.cached)} cached)` : ""} · ${count(t.tokens.output)} out`
        : null,
      t.costUSD ? `$${t.costUSD.toFixed(2)}` : null,
    ].filter(Boolean)
    return `· ${parts.join(" · ")}`
  }
  return (
    <box id={`chat-row-${id()}`} flexDirection="column" flexShrink={0} backgroundColor={markBg(p.mark())}>
      <Switch>
        <Match when={p.row().type === "group"}>
          <Group row={p.row() as Extract<Row, { type: "group" }>} tick={p.tick} onToggle={p.onToggle} />
        </Match>
        <Match when={it()?.kind === "user"}>
          <box
            flexDirection="row"
            flexShrink={0}
            marginTop={1}
            backgroundColor={p.mark() ? markBg(p.mark()) : C.panelAlt}
            paddingLeft={1}
          >
            <text fg={user()?.queued ? C.faint : C.accent}>{user()?.queued ? "⧗ " : "› "}</text>
            <text fg={user()?.queued ? C.dim : C.text} wrapMode="word" flexShrink={1}>
              {user()?.text ?? ""}
            </text>
            <Show when={user()?.queued}>
              <text fg={C.faint} wrapMode="none">
                {"  queued"}
              </text>
            </Show>
          </box>
        </Match>
        <Match when={it()?.kind === "assistant"}>
          <Reply
            it={it() as Of<"assistant">}
            head={p.row().type === "item" && p.headed((p.row() as Extract<Row, { type: "item" }>).index)}
            syntax={p.syntax}
          />
        </Match>
        <Match when={it()?.kind === "thinking"}>
          <text fg={C.faint} wrapMode="word" paddingLeft={2} flexShrink={0}>
            {thought()}
          </text>
        </Match>
        <Match when={it()?.kind === "tool"}>
          <Tool it={it() as Of<"tool">} tick={p.tick} />
        </Match>
        <Match when={it()?.kind === "approval"}>
          <text wrapMode="word" paddingLeft={2} flexShrink={0}>
            <span style={{ fg: askColor() }}>{askGlyph()}</span>
            <span style={{ fg: C.dim }}>{askWord()}</span>
            <span style={{ fg: C.faint }}>{`  ${ask()?.detail ?? ""}`}</span>
          </text>
        </Match>
        <Match when={it()?.kind === "notice" && (it() as Of<"notice">).tone === "session"}>
          <Started it={it() as Of<"notice">} tick={p.tick} started={p.started} onOpen={p.onOpen} />
        </Match>
        <Match when={it()?.kind === "notice" && (it() as Of<"notice">).tone === "switch"}>
          <text fg={C.accent} wrapMode="none" marginTop={1} flexShrink={0}>
            {`── ${(it() as Of<"notice">).text} ──`}
          </text>
        </Match>
        <Match when={it()?.kind === "notice"}>
          <text
            fg={(it() as Of<"notice">).tone === "error" ? C.red : C.dim}
            wrapMode="word"
            marginTop={(it() as Of<"notice">).tone === "info" ? 1 : 0}
            flexShrink={0}
          >
            {`${(it() as Of<"notice">).tone === "error" ? "✗" : "◇ arco:"} ${(it() as Of<"notice">).text}`}
          </text>
        </Match>
        <Match when={it()?.kind === "turn"}>
          <text fg={turnEnd() === "completed" ? C.faint : C.yellow} wrapMode="none" paddingLeft={2} flexShrink={0}>
            {turnLine()}
          </text>
        </Match>
      </Switch>
    </box>
  )
}
