/**
 * The start screen: the ARCO wordmark with its pickaxe, what is happening while the dashboard gets
 * ready, then Enter to start. Each step line is a real step, shown as it happens (the daemon
 * starting or already running, the sessions loaded). Enter swings the pickaxe while a short
 * "starting arco" bar fills, then the dashboard opens; Enter again skips the swing.
 */
import type { KeyEvent } from "@opentui/core"
import { useKeyboard, useTerminalDimensions } from "@opentui/solid"
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import { LOCKUP, lockupRows, REST, swingAt, SWING_MS } from "./art.ts"
import { C, SPIN } from "./theme.ts"
import { icon } from "./icons.ts"

/** The wordmark for terminals too small for the full art. */
export const WORDMARK = ["▄▀█ █▀█ █▀▀ █▀█", "█▀█ █▀▄ █▄▄ █▄█"]
export const TAGLINE = "parallel coding agents, one dashboard"

export interface Step {
  label: string
  state: "running" | "done" | "failed"
  /** More about the step: why it failed, where to look. */
  detail?: string
}

export function Splash(props: { version: string; steps: Step[]; ready: boolean; onStart: () => void; onQuit: () => void }) {
  const dims = useTerminalDimensions()
  // The art with the tagline, steps and prompt below it needs about 16 rows.
  const big = () => dims().width >= LOCKUP.width + 4 && dims().height >= 20
  const width = () => (big() ? LOCKUP.width : TAGLINE.length + 2)

  const t0 = Date.now()
  const [now, setNow] = createSignal(t0)
  const timer = setInterval(() => setNow(Date.now()), 33)
  onCleanup(() => clearInterval(timer))
  const tick = () => Math.floor((now() - t0) / 100)

  const failed = () => props.steps.some((s) => s.state === "failed")
  const [wanted, setWanted] = createSignal(false)
  const [launchedAt, setLaunchedAt] = createSignal<number | null>(null)
  const elapsed = () => {
    const at = launchedAt()
    // now() lags the clock by up to a tick, so this starts at zero rather than below it.
    return at === null ? null : Math.max(0, now() - at)
  }
  let started = false
  // Started on the next turn, so a key never reaches the dashboard that replaces this screen.
  const start = () => {
    if (started) return
    started = true
    setTimeout(props.onStart, 0)
  }
  // Enter pressed while loading launches as soon as everything is ready.
  createEffect(() => {
    if (wanted() && props.ready && launchedAt() === null) setLaunchedAt(Date.now())
  })
  createEffect(() => {
    const e = elapsed()
    if (e !== null && e >= SWING_MS) start()
  })

  useKeyboard((key: KeyEvent) => {
    key.preventDefault()
    key.stopPropagation()
    if (key.name === "return") {
      if (failed()) return
      if (launchedAt() !== null) start()
      else setWanted(true)
    } else if (key.name === "q" || key.name === "escape" || (key.ctrl && key.name === "c")) setTimeout(props.onQuit, 0)
  })

  const rows = createMemo(() => {
    const e = elapsed()
    return lockupRows(e === null ? { deg: REST, sparks: 0 } : swingAt(e))
  })

  const glyph = (s: Step) =>
    s.state === "done"
      ? { text: icon("check"), color: C.green }
      : s.state === "failed"
        ? { text: icon("cross"), color: C.red }
        : { text: SPIN[tick() % SPIN.length]!, color: C.cyan }
  // A slow pulse on the prompt: bright most of the time, briefly dim.
  const promptColor = () => (tick() % 16 < 11 ? C.text : C.dim)
  const bar = () => {
    const total = Math.max(0, width() - " starting arco  ".length - 1)
    const filled = Math.min(total, Math.round((total * (elapsed() ?? 0)) / SWING_MS))
    return { filled: "━".repeat(filled), rest: "━".repeat(total - filled) }
  }

  return (
    <box width="100%" height="100%" backgroundColor={C.bg} justifyContent="center" alignItems="center">
      <box flexDirection="column" width={width()}>
        <Show
          when={big()}
          fallback={
            <>
              <text fg={C.accent}>{WORDMARK[0]}</text>
              <text>
                <span style={{ fg: C.accent }}>{WORDMARK[1]}</span>
                <span style={{ fg: C.faint }}>{`  ${props.version}`}</span>
              </text>
              <text fg={C.dim}>{TAGLINE}</text>
            </>
          }
        >
          <For each={rows()}>
            {(row) => (
              <text>
                <For each={row}>{(run) => <span style={{ fg: run.fg, bg: run.bg }}>{run.text}</span>}</For>
              </text>
            )}
          </For>
          <text>
            <span style={{ fg: C.dim }}>{TAGLINE}</span>
            <span style={{ fg: C.faint }}>{`   ${props.version}`}</span>
          </text>
        </Show>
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
          when={launchedAt() !== null}
          fallback={
            <Show
              when={props.ready}
              fallback={
                <Show when={failed()}>
                  <text fg={C.dim}>q to quit</text>
                </Show>
              }
            >
              <text>
                <span style={{ fg: C.accent }}>→</span>
                <span style={{ fg: promptColor() }}>{"  enter to start"}</span>
                <span style={{ fg: C.faint }}>{"    q quit"}</span>
              </text>
            </Show>
          }
        >
          <text>
            <span style={{ fg: C.cyan }}>{SPIN[tick() % SPIN.length]}</span>
            <span style={{ fg: C.text }}>{" starting arco  "}</span>
            <span style={{ fg: C.accent }}>{bar().filled}</span>
            <span style={{ fg: C.border }}>{bar().rest}</span>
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
