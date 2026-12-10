/** how arco's screens were left, remembered between runs (not settings: those live in config.toml): ~/.arco/ui.json. */
import path from "node:path"
import { readFileSync, writeFileSync } from "node:fs"
import { paths } from "@arco/core/platform/paths"

export interface UiState {
  /** the dashboard's sidebar width. */
  sidebarWidth?: number
  /** arco's chats hide tool calls and thinking. */
  chatZen?: boolean
}

export const uiStateFile = () => path.join(paths.home, "ui.json")

export function loadUiState(): UiState {
  try {
    return JSON.parse(readFileSync(uiStateFile(), "utf8"))
  } catch {
    return {}
  }
}

/** remembers part of it; one that can't be written is forgotten when arco closes. */
export function saveUiState(change: Partial<UiState>) {
  try {
    writeFileSync(uiStateFile(), JSON.stringify({ ...loadUiState(), ...change }, null, 2) + "\n")
  } catch {}
}
