/**
 * the dashboard's state and what acts on it, for its keys and its view to share. each part is a
 * module of this folder:
 *   screen    what's shown and what's open over it (view, typing, the footer's message, dialogs)
 *   sessions  the sessions, what's selected, conflicts, accounts; the title and the bell
 *   layout    the sidebar's width and the room it leaves
 *   changes   the selected session's diff and events
 *   terminal  its embedded terminal, attached to the daemon's PTY
 *   form      the new-session form
 * this module puts them together, with what spans several: what opens first, and what happens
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
  // as it is now: selecting the first session as they load reports that selection back up.
  const reselect = props.select

  onMount(async () => {
    await sessions.load()
    if (props.focus && state.sessions.some((x) => x.id === props.focus)) {
      // opened to sign in: straight into the login's terminal, once it is attached.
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
    // the project's arco agent is always there, first in the list: a chat costs nothing until it's written to.
    if (props.project.id && props.project.exists)
      void client.request("agent.start", { project: props.project.path }).then(
        (a) => sessions.upsert(a),
        () => {},
      )
  })
  // the session shown is handed off while it's shown (by w, or by its own agent when the user asked it in its chat):
  // the view goes with the work to the session that took it over, typing into it if it was typing into the old one.
  // an old session handed off long ago, opened later, stays open.
  let seen: { id: string | null; to: unknown } = { id: null, to: undefined }
  createEffect(() => {
    const s = selected()
    const to = s?.meta.handedOffTo
    const was = seen
    seen = { id: s?.id ?? null, to }
    if (!s || was.id !== s.id || was.to || typeof to !== "string") return
    const typing = mode() === "terminal"
    const follow = (n: number) => {
      if (selectedId() !== s.id) return // the user went elsewhere meanwhile
      if (!state.sessions.some((x) => x.id === to)) return void (n > 0 && setTimeout(() => follow(n - 1), 250))
      setSelectedId(to)
      if (!typing) return
      const tryEnter = (k: number) =>
        terminal.hasTerminal() && selected()?.id === to
          ? terminal.enterTerminal()
          : k > 0 && setTimeout(() => tryEnter(k - 1), 200)
      setTimeout(() => tryEnter(20), 200)
    }
    follow(20)
  })
  // another session or view: its terminal attached, or its diff or events loaded.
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
