/**
 * a list to pick from over the dashboard: typing filters it (every word must match, in any
 * order), ↑↓ choose, Enter picks, Esc closes. Ctrl+K's sessions and ! for a project's scripts.
 */
import type { KeyEvent } from "@opentui/core"
import { useKeyboard } from "@opentui/solid"
import { createMemo, createSignal, For, Show } from "solid-js"
import { C } from "./theme.ts"
import { rowClick, wheel } from "./mouse.ts"

export interface PickItem {
  label: string
  hint?: string
  /** extra words it's found by, not shown. */
  words?: string
  fg?: string
}

export function Picker(props: {
  title: string
  items: PickItem[]
  width: number
  height: number
  left: number
  top: number
  /** what's shown when nothing matches, or there's nothing at all. */
  empty: string
  onPick: (index: number) => void
  onClose: () => void
}) {
  const [query, setQuery] = createSignal("")
  const [sel, setSel] = createSignal(0)
  const shown = createMemo(() => {
    const words = query().toLowerCase().split(/\s+/).filter(Boolean)
    return props.items
      .map((it, i) => ({ it, i }))
      .filter(({ it }) => {
        const hay = `${it.label} ${it.hint ?? ""} ${it.words ?? ""}`.toLowerCase()
        return words.every((w) => hay.includes(w))
      })
  })
  const rows = () => Math.max(1, props.height - 4)
  const start = () => Math.max(0, Math.min(sel() - Math.floor(rows() / 2), shown().length - rows()))

  useKeyboard((key: KeyEvent) => {
    key.stopPropagation()
    key.preventDefault()
    if (key.name === "escape" || (key.ctrl && (key.name === "k" || key.name === "c"))) return props.onClose()
    if (key.name === "up" || (key.ctrl && key.name === "p")) return setSel((s) => Math.max(0, s - 1))
    if (key.name === "down" || (key.ctrl && key.name === "n")) return setSel((s) => Math.min(shown().length - 1, s + 1))
    if (key.name === "return") {
      const pick = shown()[sel()]
      if (pick) props.onPick(pick.i)
      return
    }
    if (key.name === "backspace") {
      setQuery((q) => q.slice(0, -1))
      return setSel(0)
    }
    const ch = key.sequence
    if (ch && ch.length === 1 && ch >= " " && !key.ctrl && !key.meta) {
      setQuery((q) => q + ch)
      setSel(0)
    }
  })

  return (
    <box
      position="absolute"
      left={props.left}
      top={props.top}
      width={props.width}
      height={props.height}
      border
      borderStyle="rounded"
      borderColor={C.accent}
      title={` ${props.title} `}
      backgroundColor={C.panelAlt}
      flexDirection="column"
      paddingLeft={1}
      paddingRight={1}
      onMouseScroll={wheel((d) => setSel((s) => Math.max(0, Math.min(shown().length - 1, s + d))))}
    >
      <text wrapMode="none">
        <span style={{ fg: C.accent }}>{"› "}</span>
        <span style={{ fg: C.text }}>{query()}</span>
        <span style={{ fg: C.faint }}>{query() ? "" : "type to filter"}</span>
      </text>
      <Show when={shown().length} fallback={<text fg={C.dim}>{` ${props.empty}`}</text>}>
        <For each={shown().slice(start(), start() + rows())}>
          {(r, k) => {
            const on = () => start() + k() === sel()
            return (
              <box
                backgroundColor={on() ? C.selection : undefined}
                {...rowClick(
                  () => false,
                  () => props.onPick(r.i),
                )}
              >
                <text wrapMode="none">
                  <span style={{ fg: on() ? C.accent : C.faint }}>{on() ? "▸ " : "  "}</span>
                  <span style={{ fg: r.it.fg ?? C.text }}>{r.it.label}</span>
                  <span style={{ fg: C.faint }}>{r.it.hint ? `  ${r.it.hint}` : ""}</span>
                </text>
              </box>
            )
          }}
        </For>
      </Show>
      <box flexGrow={1} />
      <text
        wrapMode="none"
        fg={C.faint}
      >{`  ↑↓ choose  ⏎ pick  esc close  ${shown().length} of ${props.items.length}`}</text>
    </box>
  )
}
