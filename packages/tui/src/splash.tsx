/**
 * The start screen: arco's wordmark, what is happening while the dashboard gets ready, then Enter
 * to start. Each step line is a real step, shown as it happens (the daemon starting or already
 * running, the sessions loaded), never a timed animation.
 */
import type { KeyEvent } from "@opentui/core"
import { useKeyboard } from "@opentui/solid"
import { createSignal, For, onCleanup, Show } from "solid-js"
import { C, SPIN } from "./theme.ts"

export const WORDMARK = ["▄▀█ █▀█ █▀▀ █▀█", "█▀█ █▀▄ █▄▄ █▄█"]
export const TAGLINE = "parallel coding agents, one dashboard"

export interface Step {
  label: string
  state: "running" | "done" | "failed"
  /** More about the step: why it failed, where to look. */
  detail?: string
}

export function Splash(props: { version: string; steps: Step[]; ready: boolean; onStart: () => void; onQuit: () => void }) {
  const [tick, setTick] = createSignal(0)
  const timer = setInterval(() => setTick((t) => t + 1), 100)
  onCleanup(() => clearInterval(timer))
  const failed = () => props.steps.some((s) => s.state === "failed")

  useKeyboard((key: KeyEvent) => {
    key.preventDefault()
    key.stopPropagation()
    // Started on the next turn, so this key never reaches the dashboard that replaces this screen.
    if (key.name === "return" && !failed()) setTimeout(props.onStart, 0)
    else if (key.name === "q" || key.name === "escape" || (key.ctrl && key.name === "c")) setTimeout(props.onQuit, 0)
  })

  const glyph = (s: Step) =>
    s.state === "done"
      ? { text: "✓", color: C.green }
      : s.state === "failed"
        ? { text: "✗", color: C.red }
        : { text: SPIN[tick() % SPIN.length]!, color: C.cyan }
  // A slow pulse on the prompt: bright most of the time, briefly dim.
  const promptColor = () => (tick() % 16 < 11 ? C.text : C.dim)

  return (
    <box width="100%" height="100%" backgroundColor={C.bg} justifyContent="center" alignItems="center">
      <box flexDirection="column" width={TAGLINE.length + 2}>
        <text fg={C.accent}>{WORDMARK[0]}</text>
        <text>
          <span style={{ fg: C.accent }}>{WORDMARK[1]}</span>
          <span style={{ fg: C.faint }}>{`  ${props.version}`}</span>
        </text>
        <text fg={C.dim}>{TAGLINE}</text>
        <text> </text>
        <For each={props.steps}>
          {(s) => (
            <>
              <text>
                <span style={{ fg: glyph(s).color }}>{glyph(s).text}</span>
                <span style={{ fg: s.state === "failed" ? C.red : s.state === "done" ? C.text : C.dim }}>{` ${s.label}${s.state === "running" ? "…" : ""}`}</span>
              </text>
              <Show when={s.detail}>
                <text fg={C.dim}>{`  ${s.detail}`}</text>
              </Show>
            </>
          )}
        </For>
        <text> </text>
        <Show
          when={props.ready}
          fallback={
            <Show when={failed()}>
              <text fg={C.dim}>q to quit</text>
            </Show>
          }
        >
          <text>
            <span style={{ fg: C.accent }}>⏎</span>
            <span style={{ fg: promptColor() }}>{"  enter to start"}</span>
            <span style={{ fg: C.faint }}>{"    q quit"}</span>
          </text>
        </Show>
      </box>
    </box>
  )
}

/** "3 sessions · 1 working · 1 needs you", or that there are none yet. */
export function sessionsLine(c: { total: number; working: number; waiting: number; attention: number }): string {
  if (!c.total) return "no sessions yet"
  const parts = [`${c.total} session${c.total === 1 ? "" : "s"}`]
  if (c.working) parts.push(`${c.working} working`)
  if (c.attention) parts.push(`${c.attention} need${c.attention === 1 ? "s" : ""} you`)
  if (c.waiting) parts.push(`${c.waiting} waiting`)
  return parts.join(" · ")
}
