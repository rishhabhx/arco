/**
 * The icons the screens draw, in one of two sets. Plain: symbols that Windows' default terminal
 * fonts (Consolas, Cascadia Mono) both have, so none is borrowed from another font and drawn
 * wider than its cell; and no icon where a symbol would only decorate. Nerd: Nerd Font icons, for a terminal set in a font
 * that has them ([display] icons = "nerd" in config.toml, or i on the Settings tab).
 *
 * Every icon is one cell. `lead` puts a space after an icon that comes before text, and gives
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
  models: "",
  review: "",
  limits: "",
  group: "▾",
  repo: "",
  branch: "",
  file: "",
  add: "+",
  check: "√",
  cross: "×",
  alert: "!",
  question: "?",
  waiting: "●",
  stopped: "■",
  detached: "○",
  queued: "…",
  idle: "◌",
  views: "□",
  external: "→",
}

/** File icons by extension (Nerd set only); others get the plain file icon. */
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

/** The set in use; screens that read it redraw when it changes. */
export const iconStyle = style

/** Takes the set from config.toml (once, at start). */
export function loadIconStyle() {
  try {
    setStyle(loadUserConfig().display.icons === "nerd" ? "nerd" : "plain")
  } catch {
    setStyle("plain")
  }
}

/** Switches the set and keeps the choice in config.toml. */
export function setIconStyle(next: IconStyle) {
  saveDisplay({ icons: next })
  setStyle(next)
}

export function icon(name: IconName): string {
  return (style() === "nerd" ? NERD : PLAIN)[name]
}

/** The icon and a space, to go before text; nothing where the set has no icon. */
export function lead(name: IconName): string {
  const i = icon(name)
  return i ? i + " " : ""
}

/** The Nerd icon and a space, for decoration that plain symbols would only clutter (card titles); nothing in the plain set. */
export function nerdLead(name: IconName): string {
  return style() === "nerd" ? NERD[name] + " " : ""
}

/** A file's icon and a space, by its extension; nothing in the plain set. */
export function fileLead(file: string): string {
  if (style() !== "nerd") return ""
  const ext = file.split(".").pop()?.toLowerCase() ?? ""
  return (FILES[ext] ?? NERD.file) + " "
}
