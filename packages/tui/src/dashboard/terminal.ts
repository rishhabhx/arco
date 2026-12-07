/**
 * the selected session's terminal: one embedded terminal emulator attached to the daemon's PTY for
 * it, and typing into it (Enter) or back to the dashboard (Ctrl+]).
 */
import { type BoxRenderable, EmbeddedTerminalRenderable, type TerminalColors } from "@opentui/core"
import { createEffect, on, onCleanup } from "solid-js"
import { type Attachment, ReplyFilter, type SessionInfo } from "@arco/core"
import { paletteSequences } from "../ui/palette.ts"
import { live } from "./shared.ts"
import type { Screen } from "./screen.ts"
import type { Sessions } from "./sessions.ts"
import type { Layout } from "./layout.ts"

export function createTerminal(screen: Screen, sessions: Sessions, layout: Layout) {
  const { client, renderer, mode, setMode, flash } = screen
  const { selected } = sessions
  const { pane } = layout
  let host: BoxRenderable | undefined
  let term: EmbeddedTerminalRenderable | null = null
  let att: Attachment | null = null
  let attachSeq = 0
  // the user's terminal colours (palette, default text and background), asked for at startup and
  // updated whenever the renderer learns newer ones. every embedded terminal starts with them, so
  // agents look here as they would in that terminal, and the daemon gets them to answer agents
  // that ask the terminal for its colours. a terminal that doesn't answer leaves both as they were.
  let outerColors: TerminalColors | null = null
  const applyOuterColors = (colors: TerminalColors) => {
    outerColors = colors
    term?.write(paletteSequences(colors))
    const known = {
      palette: colors.palette,
      foreground: colors.defaultForeground,
      background: colors.defaultBackground,
    }
    if (known.foreground || known.background || known.palette.some(Boolean))
      void client.request("colors.set", known).catch(() => {})
  }
  void renderer.getPalette({ size: 16, timeout: 1500 }).then(applyOuterColors, () => {})
  renderer.on("palette", applyOuterColors)
  onCleanup(() => renderer.off("palette", applyOuterColors))
  const teardown = () => {
    attachSeq++
    if (att) void att.detach()
    att = null
    if (term) {
      host?.remove(term)
      term.destroy()
    }
    term = null
  }
  const attachTo = async (s: SessionInfo | undefined) => {
    teardown()
    const seq = attachSeq
    // a chat has no terminal: arco draws it (ui/chat/view.tsx).
    if (!s || !host || s.kind === "external" || s.meta.transport === "chat") return
    const t = new EmbeddedTerminalRenderable(renderer, {
      id: `term-${s.id}-${seq}`,
      cols: s.cols,
      rows: s.rows,
      width: s.cols,
      height: s.rows,
      maxScrollback: 256 * 1024,
      // only the focused dashboard forwards keys and terminal replies, so a background view
      // never answers the agent's terminal queries twice. replies the daemon gives itself are
      // never forwarded.
      onData: (d, source) => {
        if (mode() !== "terminal" || !att) return
        if (source !== "response" || !att.answersQueries) return att.write(d)
        const kept = replies.filter(d).data
        if (kept.length) att.write(kept)
      },
      onMouseDown: () => enterTerminal(),
    })
    host.add(t)
    term = t
    if (outerColors) t.write(paletteSequences(outerColors))
    const replies = new ReplyFilter()
    try {
      const a = await client.attach(s.id, {
        cols: pane().cols,
        rows: pane().rows,
        interactive: true,
        claim: false,
        onData: (d) => {
          replies.noteOutput(d)
          t.write(d)
        },
      })
      if (seq !== attachSeq) return void a.detach()
      att = a
    } catch (e: any) {
      t.write(`\r\n[arco] could not attach: ${e?.message ?? e}\r\n`)
    }
  }
  // the emulator always matches the PTY's size; the pane clips it if another terminal owns a larger size.
  createEffect(() => {
    const s = selected()
    if (term && s && (term.width !== s.cols || term.height !== s.rows)) {
      term.width = s.cols
      term.height = s.rows
    }
  })
  createEffect(
    on(pane, (p) => {
      if (mode() === "terminal") att?.resize(p.cols, p.rows, true)
    }),
  )
  onCleanup(teardown)
  const enterTerminal = () => {
    const s = selected()
    if (s?.kind === "external") {
      flash(
        `${s.id} runs ${s.meta.where ? `in ${s.meta.where}` : "outside arco"}; arco can't type into it. A adopts it into arco.`,
      )
      return
    }
    // a chat: writing to it, whatever its state (a stopped one starts again with the next message).
    if (s?.meta.transport === "chat") return void setMode("terminal")
    if (!s || !term) return
    if (!live(s)) {
      flash(`${s.id} is not running. Press R to resume it.`)
      return
    }
    setMode("terminal")
    term.focus()
    att?.claim(pane().cols, pane().rows)
  }
  const leaveTerminal = () => {
    setMode("nav")
    term?.blur()
  }
  return {
    /** the box the terminal is drawn in, once the view has it. */
    setHost: (box: BoxRenderable) => {
      host = box
    },
    /** whether a terminal is attached to show. */
    hasTerminal: () => term !== null,
    attachTo,
    teardown,
    enterTerminal,
    leaveTerminal,
  }
}

export type Terminal = ReturnType<typeof createTerminal>
