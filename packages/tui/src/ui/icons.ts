/**
 * the icons the screens draw, in one of two sets. plain: symbols every terminal font has, and no
 * icon where a symbol would only decorate. nerd: Nerd Font icons, for a terminal set in a font
 * that has them ([display] icons = "nerd" in config.toml, or i on the Settings tab).
 *
 * every icon is one cell. `lead` puts a space after an icon that comes before text, and gives
 * nothing at all where the set has no icon, so plain text never gains a stray space.
 */
import { createSignal } from "solid-js"
import { loadUserConfig, saveDisplay } from "@arco/core"

export type IconStyle = "plain" | "nerd"

const NERD = {
  // screens, views and cards
  projects: "",
  activity: "",
  settings: "",
  terminal: "",
  diff: "",
  events: "",
  sessions: "",
  calendar: "",
  accounts: "",
  skills: "",
  models: "",
  review: "",
  limits: "",
  // things
  group: "",
  repo: "",
  branch: "",
  file: "",
  add: "",
  // states and marks
  check: "",
  cross: "",
  alert: "",
  question: "",
  waiting: "",
  stopped: "",
  detached: "",
  queued: "",
  idle: "",
  views: "",
  external: "",
}

export type IconName = keyof typeof NERD

const PLAIN: Record<IconName, string> = {
  projects: "",
  activity: "",
  settings: "",
  terminal: "",
  diff: "",
  events: "",
  sessions: "",
  calendar: "",
  accounts: "",
  skills: "",
  models: "",
  review: "",
  limits: "",
  group: "▾",
  repo: "",
  branch: "",
  file: "",
  add: "+",
  check: "✓",
  cross: "✗",
  alert: "!",
  question: "?",
  waiting: "◐",
  stopped: "■",
  detached: "○",
  queued: "…",
  idle: "◌",
  views: "▣",
  external: "⇱",
}

/** file icons by extension (Nerd set only); others get the plain file icon. */
const FILES: Record<string, string> = {
  ts: "",
  tsx: "",
  js: "",
  jsx: "",
  mjs: "",
  cjs: "",
  json: "",
  md: "",
  py: "",
  rs: "",
  go: "",
  css: "",
  html: "",
  sh: "",
  yml: "",
  yaml: "",
  toml: "",
  zig: "",
}

const [style, setStyle] = createSignal<IconStyle>("plain")

/** the set in use; screens that read it redraw when it changes. */
export const iconStyle = style

/** takes the set from config.toml (once, at start). */
export function loadIconStyle() {
  try {
    setStyle(loadUserConfig().display.icons === "nerd" ? "nerd" : "plain")
  } catch {
    setStyle("plain")
  }
}

/** switches the set and keeps the choice in config.toml. */
export function setIconStyle(next: IconStyle) {
  saveDisplay({ icons: next })
  setStyle(next)
}

export function icon(name: IconName): string {
  return (style() === "nerd" ? NERD : PLAIN)[name]
}

/** the icon and a space, to go before text; nothing where the set has no icon. */
export function lead(name: IconName): string {
  const i = icon(name)
  return i ? i + " " : ""
}

/** the Nerd icon and a space, for decoration that plain symbols would only clutter (card titles); nothing in the plain set. */
export function nerdLead(name: IconName): string {
  return style() === "nerd" ? NERD[name] + " " : ""
}

/** an icon in a given set, whichever is in use (to show the two side by side). */
export function iconIn(set: IconStyle, name: IconName): string {
  return (set === "nerd" ? NERD : PLAIN)[name]
}

/** a file's icon and a space in a given set, by its extension. */
export function fileLeadIn(set: IconStyle, file: string): string {
  if (set !== "nerd") return ""
  const ext = file.split(".").pop()?.toLowerCase() ?? ""
  return (FILES[ext] ?? NERD.file) + " "
}

/** a file's icon and a space, by its extension; nothing in the plain set. */
export function fileLead(file: string): string {
  if (style() !== "nerd") return ""
  const ext = file.split(".").pop()?.toLowerCase() ?? ""
  return (FILES[ext] ?? NERD.file) + " "
}
