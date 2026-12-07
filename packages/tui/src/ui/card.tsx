/** the dashboard's framed sections: a rounded border with the title in it, a key hint at the bottom. */
import { createMemo, For } from "solid-js"
import { C } from "./theme.ts"
import { nerdLead, type IconName } from "./icons.ts"

/** columns a card takes beyond its contents: the border and one cell of padding on each side. */
export const CARD_CHROME = 4

/** a card that grows takes the room left in its column, and gives it back to the cards after it when there's too little. */
export function Card(p: {
  title: string
  icon?: IconName
  hint?: string
  width: number | "100%"
  grow?: boolean
  accent?: boolean
  pad?: number
  children: any
}) {
  return (
    <box
      border
      borderStyle="rounded"
      borderColor={p.accent ? C.accent : C.border}
      title={` ${p.icon ? nerdLead(p.icon) : ""}${p.title} `}
      titleColor={C.text}
      titleAlignment="left"
      bottomTitle={p.hint ? ` ${p.hint} ` : undefined}
      bottomTitleAlignment="right"
      width={p.width}
      flexGrow={p.grow ? 1 : 0}
      flexShrink={p.grow ? 1 : 0}
      flexBasis={p.grow ? 0 : undefined}
      flexDirection="column"
      paddingLeft={p.pad ?? 1}
      paddingRight={p.pad ?? 1}
    >
      {p.children}
    </box>
  )
}

/** a run of text in one colour, for a card's top edge. */
export interface Seg {
  text: string
  fg: string
  bg?: string
}

const segsLen = (segs: Seg[]) => segs.reduce((n, s) => n + s.text.length, 0)

/** segments cut to `max` cells, the last one kept ending in "…" when anything was cut. */
export function clipSegs(segs: Seg[], max: number): Seg[] {
  if (segsLen(segs) <= max) return segs
  const out: Seg[] = []
  let room = Math.max(0, max - 1)
  for (const s of segs) {
    if (room <= 0) break
    out.push({ ...s, text: s.text.slice(0, room) })
    room -= s.text.length
  }
  if (out.length && max > 0) out[out.length - 1]!.text += "…"
  return out
}

/**
 * a card like Card whose top edge carries coloured text: the title on the left, more on the right
 * (a badge). the title gives way first when the edge is too narrow for both.
 *
 *   ╭─ title ──────────────── right ─╮
 */
export function FramedCard(p: {
  width: number
  title: Seg[]
  right?: Seg[]
  hint?: string
  accent?: boolean
  grow?: boolean
  /** its whole height: a card holding a scrollbox needs one where its parent doesn't give it a size. */
  height?: number
  pad?: number
  children: any
}) {
  const border = () => (p.accent ? C.accent : C.border)
  const rightW = () => (p.right?.length ? segsLen(p.right) + 2 : 0)
  // "╭─ " + title + " " + rule + [" " right " "] + "─╮"
  const title = createMemo(() => clipSegs(p.title, Math.max(0, p.width - 7 - rightW())))
  const rule = () => Math.max(1, p.width - 6 - segsLen(title()) - rightW())
  return (
    <box flexDirection="column" width={p.width} height={p.height} flexGrow={p.grow ? 1 : 0} flexShrink={0}>
      <text wrapMode="none" flexShrink={0}>
        <span style={{ fg: border() }}>{"╭─ "}</span>
        <For each={title()}>{(s) => <span style={{ fg: s.fg, bg: s.bg }}>{s.text}</span>}</For>
        <span style={{ fg: border() }}>{" " + "─".repeat(rule()) + (p.right?.length ? " " : "")}</span>
        <For each={p.right ?? []}>{(s) => <span style={{ fg: s.fg, bg: s.bg }}>{s.text}</span>}</For>
        <span style={{ fg: border() }}>{(p.right?.length ? " " : "") + "─╮"}</span>
      </text>
      <box
        border={["left", "right", "bottom"]}
        borderStyle="rounded"
        borderColor={border()}
        bottomTitle={p.hint ? ` ${p.hint} ` : undefined}
        bottomTitleAlignment="right"
        flexGrow={1}
        flexDirection="column"
        paddingLeft={p.pad ?? 1}
        paddingRight={p.pad ?? 1}
      >
        {p.children}
      </box>
    </box>
  )
}
