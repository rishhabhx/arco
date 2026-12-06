/** what the selected session changed (the Diff view: every change, or one turn's) and what happened to it (the Activity view's events). */
import { RGBA, SyntaxStyle } from "@opentui/core"
import { createEffect, createSignal, on } from "solid-js"
import { C, splitPatch } from "../ui/theme.ts"
import type { DiffState } from "./shared.ts"
import type { Screen } from "./screen.ts"
import type { Sessions } from "./sessions.ts"

export function createChanges(screen: Screen, sessions: Sessions) {
  const { client, renderer } = screen
  const { selectedId } = sessions
  const [diff, setDiff] = createSignal<DiffState | null>(null)
  const [diffIndex, setDiffIndex] = createSignal(0)
  /** the diff view shows every change (null), or what one turn changed; with the session's turns. */
  const [diffTurn, setDiffTurn] = createSignal<number | null>(null)
  const [turns, setTurns] = createSignal<{ n: number; at: number; files: number | null }[]>([])
  // another session: its every change again.
  createEffect(on(selectedId, () => setDiffTurn(null), { defer: true }))
  const [events, setEvents] = createSignal<{ ts: number; type: string; data: any }[]>([])
  const loadDiff = async (id: string, turn: number | null = diffTurn()) => {
    setDiff({ sessionId: id, files: [], patches: [], truncated: false, held: [], loading: true, error: null })
    void client.request("session.turns", { id }).then(
      (t: any[]) => selectedId() === id && setTurns(t),
      () => setTurns([]),
    )
    try {
      const d =
        turn === null
          ? await client.request("session.diff", { id })
          : await client.request("session.turnDiff", { id, n: turn })
      if (selectedId() !== id) return
      setDiffIndex(0)
      setDiff({
        sessionId: id,
        files: d.files,
        patches: splitPatch(d.patch),
        truncated: d.truncated,
        held: "held" in d ? (d.held ?? []) : [],
        loading: false,
        error: null,
      })
    } catch (e: any) {
      setDiff({
        sessionId: id,
        files: [],
        patches: [],
        truncated: false,
        held: [],
        loading: false,
        error: e?.message ?? String(e),
      })
    }
  }
  const loadEvents = async (id: string) =>
    setEvents(await client.request("session.events", { id, limit: 60 }).catch(() => []))
  const syntax = SyntaxStyle.fromStyles(
    {
      default: { fg: RGBA.fromHex(C.text) },
      keyword: { fg: RGBA.fromHex("#ff7b72"), bold: true },
      string: { fg: RGBA.fromHex("#a5d6ff") },
      comment: { fg: RGBA.fromHex("#8b949e"), italic: true },
      number: { fg: RGBA.fromHex("#79c0ff") },
      function: { fg: RGBA.fromHex("#d2a8ff") },
      type: { fg: RGBA.fromHex("#ffa657") },
    },
    renderer.nativeScene,
  )
  return { diff, diffIndex, setDiffIndex, diffTurn, setDiffTurn, turns, events, loadDiff, loadEvents, syntax }
}

export type Changes = ReturnType<typeof createChanges>
