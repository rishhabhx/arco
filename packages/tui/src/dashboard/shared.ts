/** What the dashboard's parts share: what it's given, its layout sizes, views and helpers. */
import path from "node:path"
import { readFileSync } from "node:fs"
import type { createCliRenderer, KeyEvent } from "@opentui/core"
import { type AgentKind, type ArcoClient, type ProjectView, type SessionInfo, paths } from "@arco/core"
import type { IconName } from "../ui/icons.ts"

/** What the dashboard is given: the daemon client, the project, the renderer, and where back and quit go. */
export type DashboardProps = {
  client: ArcoClient
  project: ProjectView
  /** A session to open on, typing into its terminal (a sign-in started from the Accounts tab). */
  focus?: string | null
  /** The session to select first (the one selected before the daemon restarted), and where selection goes. */
  select?: string | null
  onSelect?: (id: string | null) => void
  back: () => void
  quit: () => void
  renderer: Renderer
}

/** Running: starting, working or waiting. */
export const live = (s?: SessionInfo) => Boolean(s && ["starting", "working", "waiting"].includes(s.status))

/** Running, held by its usage limit, and the agent said when that resets. */
export const limitKnown = (s?: SessionInfo) =>
  Boolean(s && live(s) && s.meta.blocker === "usage limit" && s.meta.limitReset)

/** The item `by` steps from `cur` in `list`, round from the end to the start. */
export const cycle = <T>(list: T[], cur: T, by: number) => list[(list.indexOf(cur) + by + list.length) % list.length]!

export const SIDEBAR_DEFAULT = 38

export const SIDEBAR_MIN = 24

/** Columns the main pane keeps however wide the sidebar gets. */
export const PANE_MIN = 40

/** The new-session form's size. */
export const FORM_W = 72
export const FORM_H = 19

/** The new-session form's width less its border and padding. */
export const FORM_INNER_W = FORM_W - 4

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
