/**
 * The dashboard's layout: the sidebar's width and the room it leaves the selected session. The
 * sidebar is resized by dragging its edge or with < and >; it always leaves the pane PANE_MIN
 * columns, and the width is remembered. One column between them is the drag handle.
 */
import { mkdirSync, writeFileSync } from "node:fs"
import { createMemo, createSignal } from "solid-js"
import { paths } from "@arco/core"
import { loadUiState, PANE_MIN, SIDEBAR_DEFAULT, SIDEBAR_MIN, uiStateFile } from "./shared.ts"
import type { Screen } from "./screen.ts"

export function createLayout(screen: Screen) {
  const { dims } = screen
  const [sidebarWant, setSidebarWant] = createSignal(loadUiState().sidebarWidth ?? SIDEBAR_DEFAULT)
  const [dragging, setDragging] = createSignal(false)
  const fitSidebar = (w: number) => Math.max(SIDEBAR_MIN, Math.min(Math.round(w), dims().width - PANE_MIN - 1))
  const side = createMemo(() => fitSidebar(sidebarWant()))
  let saveTimer: ReturnType<typeof setTimeout> | undefined
  const resizeSidebar = (w: number) => {
    setSidebarWant(fitSidebar(w))
    clearTimeout(saveTimer)
    saveTimer = setTimeout(() => {
      try {
        mkdirSync(paths.home, { recursive: true })
        writeFileSync(uiStateFile(), JSON.stringify({ ...loadUiState(), sidebarWidth: sidebarWant() }, null, 2) + "\n")
      } catch {}
    }, 400)
  }
  /** The main card, right of the sidebar and its edge. */
  const mainW = createMemo(() => Math.max(24, dims().width - side() - 1))
  /** The embedded terminal: the main card less its border and a column of room each side; the rows the header, the footer and the card's edges leave. */
  const pane = createMemo(() => ({ cols: Math.max(20, mainW() - 4), rows: Math.max(5, dims().height - 4) }))
  return { side, dragging, setDragging, resizeSidebar, mainW, pane }
}

export type Layout = ReturnType<typeof createLayout>
