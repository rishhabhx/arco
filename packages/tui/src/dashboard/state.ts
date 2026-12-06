/**
 * The dashboard's state and what acts on it, for its keys and its view to share. Each part is a
 * module of this folder:
 *   screen    what's shown and what's open over it (view, typing, the footer's message, dialogs)
 *   sessions  the sessions, what's selected, conflicts, accounts; the title and the bell
 *   layout    the sidebar's width and the room it leaves
 *   changes   the selected session's diff and events
 *   terminal  its embedded terminal, attached to the daemon's PTY
 *   form      the new-session form
 * This module puts them together, with what spans several: what opens first, and what happens
 * when another session or view is chosen.
 */
import { createEffect, on, onMount } from "solid-js"
import type { DashboardProps } from "./shared.ts"
import { createScreen } from "./screen.ts"
import { createSessions } from "./sessions.ts"
import { createLayout } from "./layout.ts"
import { createChanges } from "./changes.ts"
import { createTerminal } from "./terminal.ts"
import { createForm } from "./form.ts"

export function createDashboard(props: DashboardProps) {
  const screen = createScreen(props)
  const sessions = createSessions(screen)
  const layout = createLayout(screen)
  const changes = createChanges(screen, sessions)
  const terminal = createTerminal(screen, sessions, layout)
  const form = createForm(screen, sessions, layout)
  const { client, mode, view, setView } = screen
  const { state, selectedId, setSelectedId, selected, ordered } = sessions
  // As it is now: selecting the first session as they load reports that selection back up.
  const reselect = props.select

  onMount(async () => {
    await sessions.load()
    if (props.focus && state.sessions.some((x) => x.id === props.focus)) {
      // Opened to sign in: straight into the login's terminal, once it is attached.
      setSelectedId(props.focus)
      setView("terminal")
      const tryEnter = (n: number) =>
        terminal.hasTerminal() && selected()?.id === props.focus
          ? terminal.enterTerminal()
          : n > 0 && setTimeout(() => tryEnter(n - 1), 200)
      setTimeout(() => tryEnter(20), 200)
    } else if (reselect && ordered().some((r) => r.s.id === reselect)) setSelectedId(reselect)
    else if (!selectedId() && ordered()[0]) setSelectedId(ordered()[0]!.s.id)
    void sessions.refreshAccounts()
    void client.request("conflicts.scan", {}).catch(() => {})
  })
  // Another session or view: its terminal attached, or its diff or events loaded.
  createEffect(
    on([selectedId, view], ([id, v]) => {
      if (mode() === "terminal") terminal.leaveTerminal()
      if (v === "terminal") void terminal.attachTo(state.sessions.find((s) => s.id === id))
      else terminal.teardown()
      if (v === "diff" && id) void changes.loadDiff(id)
      if (v === "activity" && id) void changes.loadEvents(id)
    }),
  )

  return { ...screen, ...sessions, ...layout, ...changes, ...terminal, ...form }
}

export type DashboardState = ReturnType<typeof createDashboard>
