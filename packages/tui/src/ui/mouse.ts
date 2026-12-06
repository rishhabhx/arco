/**
 * the mouse, the same way on every screen: a click on a row selects it, a click on the row already selected opens it
 * (as Enter does), and the wheel moves the selection a row per notch.
 *
 * a click is the left button pressed and let go on the same cell. a drag is never one: dragging selects text to copy
 * (app.tsx), and the row it started on stays as it was. the helpers give both handlers, to spread on an element:
 * `<box {...click(fn)}>`.
 */
import type { KeyEvent, MouseEvent } from "@opentui/core"

/** where the left button went down, and when; a click is let go there. */
let down: { x: number; y: number; at: number } | null = null

const press = (e: MouseEvent) => {
  down = e.button === 0 ? { x: e.x, y: e.y, at: Date.now() } : null
}

/** whether this let-go ends a click (and not a drag); only one element takes it. */
function released(e: MouseEvent): boolean {
  const d = down
  down = null
  return d !== null && d.x === e.x && d.y === e.y && Date.now() - d.at < 1000
}

export interface Clickable {
  onMouseDown: (e: MouseEvent) => void
  onMouseUp: (e: MouseEvent) => void
}

/** a click, with where it happened. */
export function onClick(fn: (e: MouseEvent) => void): Clickable {
  return {
    onMouseDown: press,
    onMouseUp: (e) => {
      if (released(e)) fn(e)
    },
  }
}

/** a plain click. */
export function click(fn: () => void): Clickable {
  return onClick(() => fn())
}

/** a row's click: selects it, or opens it when it's already the one selected. */
export function rowClick(selected: () => boolean, select: () => void, open?: () => void): Clickable {
  return onClick(() => {
    if (selected() && open) open()
    else select()
  })
}

/** the wheel over a list: `move(-1)` a notch up, `move(1)` a notch down. */
export function wheel(move: (delta: number) => void) {
  return (e: MouseEvent) => {
    const d = e.scroll?.direction
    if (d === "up") move(-1)
    else if (d === "down") move(1)
  }
}

/** a key as if pressed, for a click that does what that key does. */
export function pressed(name: string): KeyEvent {
  return {
    name,
    sequence: "",
    raw: "",
    ctrl: false,
    meta: false,
    shift: false,
    option: false,
    number: false,
    eventType: "press",
    stopPropagation() {},
    preventDefault() {},
  } as unknown as KeyEvent
}
