/**
 * what Esc opens on the home tabs, instead of going back to the start screen: the ARCO CODE wordmark over a field of
 * pixels that keeps shuffling (ui/field.ts), the pickaxe taking a swing now and then. any key goes back to the tab it
 * came from; q quits. agents keep working all the while.
 */
import type { KeyEvent } from "@opentui/core"
import { useKeyboard, useTerminalDimensions } from "@opentui/solid"
import { createMemo, createSignal, Index, onCleanup, Show } from "solid-js"
import { LOCKUP, lockupRows, REST, swingAt, SWING_MS, TAGLINE, toRuns } from "./ui/art.ts"
import { createField, fieldPixels, stepField } from "./ui/field.ts"
import { C } from "./ui/theme.ts"
import { WORDMARK } from "./splash.tsx"
import { click } from "./ui/mouse.ts"

/** how often the field moves, and how often the pickaxe swings. */
const FRAME_MS = 90
const SWING_EVERY_MS = 7000

export function Ambient(props: { version: string; onBack: () => void; onQuit: () => void }) {
  const dims = useTerminalDimensions()
  const t0 = Date.now()
  let field = createField(dims().width, dims().height * 2)
  const [frame, setFrame] = createSignal(0)
  const timer = setInterval(() => {
    const d = dims()
    if (field.w !== d.width || field.h !== d.height * 2) field = createField(d.width, d.height * 2)
    stepField(field)
    setFrame((n) => n + 1)
  }, FRAME_MS)
  onCleanup(() => clearInterval(timer))

  const background = createMemo(() => {
    frame()
    return toRuns(fieldPixels(field))
  })
  // a swing every few seconds, sparks and all; at rest in between.
  const art = createMemo(() => {
    frame()
    const at = (Date.now() - t0) % SWING_EVERY_MS
    return lockupRows(at < SWING_MS ? swingAt(at) : { deg: REST, sparks: 0 })
  })
  const big = () => dims().width >= LOCKUP.width + 8 && dims().height >= 18
  const panel = () => {
    const w = (big() ? LOCKUP.width : WORDMARK[0]!.length) + 6
    const h = (big() ? LOCKUP.height / 2 : 2) + 6
    return {
      w,
      h,
      left: Math.max(0, Math.floor((dims().width - w) / 2)),
      top: Math.max(0, Math.floor((dims().height - h) / 2)),
    }
  }
  const pulse = () => (frame() % 22 < 15 ? C.dim : C.faint)

  let leaving = false
  // on the next turn, so the key (or click) never reaches the tab this goes back to.
  const leave = (quit: boolean) => {
    if (leaving) return
    leaving = true
    setTimeout(quit ? props.onQuit : props.onBack, 0)
  }
  useKeyboard((key: KeyEvent) => {
    key.preventDefault()
    key.stopPropagation()
    leave(key.name === "q" || (key.ctrl && key.name === "c"))
  })

  return (
    <box width="100%" height="100%" backgroundColor={C.bg} {...click(() => leave(false))}>
      <box flexDirection="column" width="100%" height="100%">
        <Index each={background()}>
          {(row) => (
            <text wrapMode="none">
              <Index each={row()}>{(run) => <span style={{ fg: run().fg, bg: run().bg }}>{run().text}</span>}</Index>
            </text>
          )}
        </Index>
      </box>
      <box
        position="absolute"
        left={panel().left}
        top={panel().top}
        width={panel().w}
        height={panel().h}
        backgroundColor={C.bg}
        border
        borderStyle="rounded"
        borderColor={C.border}
        flexDirection="column"
        alignItems="center"
        paddingTop={1}
      >
        <Show
          when={big()}
          fallback={
            <>
              <text fg={C.accent}>{WORDMARK[0]}</text>
              <text fg={C.accent}>{WORDMARK[1]}</text>
            </>
          }
        >
          <Index each={art()}>
            {(row) => (
              <text wrapMode="none">
                <Index each={row()}>{(run) => <span style={{ fg: run().fg, bg: run().bg }}>{run().text}</span>}</Index>
              </text>
            )}
          </Index>
        </Show>
        <text> </text>
        <text>
          <span style={{ fg: C.text }}>{TAGLINE}</span>
          <span style={{ fg: C.faint }}>{`   ${props.version}`}</span>
        </text>
        <text fg={pulse()}>any key or a click to go back · q quit · your agents keep working</text>
      </box>
    </box>
  )
}
