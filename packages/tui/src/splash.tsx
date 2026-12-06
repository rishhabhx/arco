/**
 * the start screen: the ARCO wordmark with its pickaxe, what is happening while the dashboard gets
 * ready, then Enter to start. each line of the boot is a real step, typed out as it happens, with when
 * it happened (the daemon, the sessions, accounts, agents, projects, the arco agent). Enter swings the
 * pickaxe while a short "starting arco code" bar fills, then the dashboard opens; Enter again skips the
 * swing.
 */
import type { KeyEvent } from "@opentui/core"
import { useKeyboard, useTerminalDimensions } from "@opentui/solid"
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import { LOCKUP, lockupRows, REST, swingAt, SWING_MS, TAGLINE } from "./ui/art.ts"
import { C, SPIN } from "./ui/theme.ts"
import { click } from "./ui/mouse.ts"

/** the wordmark for terminals too small for the full art. */
export const WORDMARK = ["▄▀█ █▀█ █▀▀ █▀█   █▀▀ █▀█ █▀▄ █▀▀", "█▀█ █▀▄ █▄▄ █▄█   █▄▄ █▄█ █▄▀ ██▄"]

export interface Step {
  label: string
  state: "running" | "done" | "failed"
  /** more about the step: why it failed, where to look. */
  detail?: string
  /** when it started, or finished (epoch ms): the time its line shows. */
  at?: number
}

/** how fast a boot line types out. */
const CHAR_MS = 6

export function Splash(props: {
  version: string
  steps: Step[]
  ready: boolean
  onStart: () => void
  onQuit: () => void
}) {
  const dims = useTerminalDimensions()
  // the art with the tagline, steps and prompt below it needs about 16 rows.
  const big = () => dims().width >= LOCKUP.width + 4 && dims().height >= 20
  const width = () => (big() ? LOCKUP.width : TAGLINE.length + 2)

  const t0 = Date.now()
  const [now, setNow] = createSignal(t0)
  const timer = setInterval(() => setNow(Date.now()), 33)
  onCleanup(() => clearInterval(timer))
  const tick = () => Math.floor((now() - t0) / 100)

  const failed = () => props.steps.some((s) => s.state === "failed")
  // each line types out once the one before it has: from when it appeared, or when that one finished typing.
  const seen: number[] = []
  const lines = createMemo(() => {
    const at = now()
    let prevEnd = t0
    return props.steps.map((s, i) => {
      seen[i] ??= at
      const text = `${s.label}${s.state === "running" ? "…" : ""}`
      const start = Math.max(seen[i]!, prevEnd)
      const shown = Math.max(0, Math.min(text.length, Math.floor((at - start) / CHAR_MS)))
      prevEnd = start + text.length * CHAR_MS
      return {
        s,
        text: text.slice(0, shown),
        started: at >= start,
        typing: shown < text.length,
        time: ((s.at ?? seen[i]!) - t0) / 1000,
      }
    })
  })
  const typed = () => lines().every((l) => !l.typing)
  /** a block cursor that blinks at the end of the line being typed. */
  const cursor = () => (tick() % 6 < 3 ? "█" : " ")
  const [wanted, setWanted] = createSignal(false)
  const [launchedAt, setLaunchedAt] = createSignal<number | null>(null)
  const elapsed = () => {
    const at = launchedAt()
    // now() lags the clock by up to a tick, so this starts at zero rather than below it.
    return at === null ? null : Math.max(0, now() - at)
  }
  let started = false
  // started on the next turn, so a key never reaches the dashboard that replaces this screen.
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

  /** Enter, or a click: start (at once if it's already swinging; else as soon as it's ready). */
  const go = () => {
    if (failed()) return
    if (launchedAt() !== null) start()
    else setWanted(true)
  }
  useKeyboard((key: KeyEvent) => {
    key.preventDefault()
    key.stopPropagation()
    if (key.name === "return") go()
    else if (key.name === "q" || key.name === "escape" || (key.ctrl && key.name === "c")) setTimeout(props.onQuit, 0)
  })

  const rows = createMemo(() => {
    const e = elapsed()
    return lockupRows(e === null ? { deg: REST, sparks: 0 } : swingAt(e))
  })

  const glyph = (s: Step) =>
    s.state === "done"
      ? { text: "✓", color: C.green }
      : s.state === "failed"
        ? { text: "✗", color: C.red }
        : { text: SPIN[tick() % SPIN.length]!, color: C.cyan }
  // a slow pulse on the prompt: bright most of the time, briefly dim.
  const promptColor = () => (tick() % 16 < 11 ? C.text : C.dim)
  const bar = () => {
    const total = Math.max(0, width() - " starting arco code  ".length - 1)
    const filled = Math.min(total, Math.round((total * (elapsed() ?? 0)) / SWING_MS))
    return { filled: "━".repeat(filled), rest: "━".repeat(total - filled) }
  }

  return (
    <box width="100%" height="100%" backgroundColor={C.bg} justifyContent="center" alignItems="center" {...click(go)}>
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
        <For each={lines()}>
          {(l) => (
            <Show when={l.started}>
              <text wrapMode="none">
                <span style={{ fg: C.faint }}>{`[${l.time.toFixed(3).padStart(7)}] `}</span>
                <span style={{ fg: glyph(l.s).color }}>{glyph(l.s).text}</span>
                <span
                  style={{ fg: l.s.state === "failed" ? C.red : l.s.state === "done" ? C.text : C.dim }}
                >{` ${l.text}`}</span>
                <span style={{ fg: C.accent }}>{l.typing ? cursor() : ""}</span>
              </text>
              <Show when={l.s.detail && !l.typing}>
                <text fg={C.dim}>{`            ${l.s.detail}`}</text>
              </Show>
            </Show>
          )}
        </For>
        <text> </text>
        <Show
          when={launchedAt() !== null}
          fallback={
            <Show
              when={props.ready && typed()}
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
          }
        >
          <text>
            <span style={{ fg: C.cyan }}>{SPIN[tick() % SPIN.length]}</span>
            <span style={{ fg: C.text }}>{" starting arco code  "}</span>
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
