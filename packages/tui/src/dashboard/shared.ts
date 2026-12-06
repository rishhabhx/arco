/** What the dashboard's parts share: its layout sizes, views and helpers. */
import path from "node:path"
import { readFileSync } from "node:fs"
import type { createCliRenderer, KeyEvent } from "@opentui/core"
import { type AgentKind, paths } from "@arco/core"
import type { IconName } from "../ui/icons.ts"

export const SIDEBAR_DEFAULT = 38

export const SIDEBAR_MIN = 24

/** Columns the main pane keeps however wide the sidebar gets. */
export const PANE_MIN = 40

/** The new-session form: 72 cells wide, less its border and padding. */
export const FORM_INNER_W = 68

/** Dashboard layout remembered between runs (not settings: those live in config.toml). */
export const uiStateFile = () => path.join(paths.home, "ui.json")

export function loadUiState(): { sidebarWidth?: number } {
  try {
    return JSON.parse(readFileSync(uiStateFile(), "utf8"))
  } catch {
    return {}
  }
}

export const AGENTS: AgentKind[] = ["claude", "codex", "opencode", "antigravity", "grok", "fx", "shell"]

export type View = "terminal" | "diff" | "activity"

export const VIEWS: { id: View; label: string; icon: IconName }[] = [
  { id: "terminal", label: "Terminal", icon: "terminal" },
  { id: "diff", label: "Diff", icon: "diff" },
  { id: "activity", label: "Activity", icon: "events" },
]

/** The diff view's file list. */
export const FILES_W = 34

export interface DiffState {
  sessionId: string
  files: { path: string; status: string; additions: number | null; deletions: number | null }[]
  patches: { path: string; patch: string }[]
  truncated: boolean
  loading: boolean
  error: string | null
}

export const isDetachKey = (key: KeyEvent) => key.raw === "\x1d" || (key.ctrl && key.name === "]")

export type Renderer = Awaited<ReturnType<typeof createCliRenderer>>
