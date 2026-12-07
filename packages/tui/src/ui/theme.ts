import os from "node:os"
import { isInside, type SessionInfo, type TurnFailure } from "@arco/core"
import { icon } from "./icons.ts"

export const C = {
  bg: "#0d1117",
  panel: "#11161d",
  panelAlt: "#161b22",
  selection: "#1f2a37",
  border: "#30363d",
  text: "#e6edf3",
  dim: "#7d8590",
  faint: "#484f58",
  accent: "#58a6ff",
  green: "#3fb950",
  yellow: "#d29922",
  red: "#f85149",
  purple: "#bc8cff",
  cyan: "#39c5cf",
}

export const AGENT_COLOR: Record<string, string> = {
  claude: "#d97757",
  codex: "#10a37f",
  opencode: "#58a6ff",
  antigravity: "#c58af9",
  grok: "#f2f2f2",
  fx: "#ff9bce",
  shell: "#7d8590",
}

export const SPIN = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]

/** sessions by what they need from the user, as the header and the start screen show them. */
export function sessionCounts(list: SessionInfo[]): {
  working: number
  waiting: number
  attention: number
  done: number
} {
  const c = { working: 0, waiting: 0, attention: 0, done: 0 }
  for (const s of list) {
    if (s.done) c.done++
    else if (s.status === "working" || s.status === "starting") c.working++
    else if (s.status === "waiting") s.attention ? c.attention++ : c.waiting++
  }
  return c
}

/** glyph, color and label for a session's state, as precise as the evidence allows. */
export function statusLook(s: SessionInfo, tick: number): { glyph: string; color: string; label: string } {
  if (s.done && !["working", "starting"].includes(s.status))
    return { glyph: icon("check"), color: C.green, label: "done" }
  // snoozed and not at work: out of the way until then (something it needs you for ends it).
  if (isSnoozed(s) && s.status !== "working" && s.status !== "starting")
    return { glyph: "z", color: C.faint, label: `snoozed until ${clockAt(s.meta.snoozedUntil as number)}` }
  // its work went on in another session: this one is closed.
  if (s.meta.handedOffTo && !["working", "starting"].includes(s.status))
    return { glyph: "→", color: C.faint, label: "handed off" }
  // its own agent asked to move it (the user asked in its chat): it moves once this turn ends.
  if (s.meta.moving && s.status === "working")
    return { glyph: SPIN[tick % SPIN.length]!, color: C.cyan, label: "moving after this turn" }
  switch (s.status) {
    case "starting":
      return { glyph: SPIN[tick % SPIN.length]!, color: C.dim, label: "starting" }
    case "working":
      return { glyph: SPIN[tick % SPIN.length]!, color: C.cyan, label: "working" }
    case "waiting":
      if (s.attention === "permission") return { glyph: icon("alert"), color: C.red, label: "needs approval" }
      if (s.meta.blocker === "usage limit") return { glyph: icon("waiting"), color: C.yellow, label: limitLabel(s) }
      if (s.meta.blocker) return { glyph: icon("question"), color: C.yellow, label: `needs ${String(s.meta.blocker)}` }
      if (s.meta.turnFailed) {
        const f = s.meta.turnFailed as TurnFailure
        if (f.retryAt)
          return {
            glyph: icon("waiting"),
            color: C.yellow,
            label: `turn failed, retrying in ${Math.max(0, Math.ceil((f.retryAt - Date.now()) / 1000))}s`,
          }
        return { glyph: icon("cross"), color: C.red, label: "turn failed" }
      }
      if (s.attention) return { glyph: icon("question"), color: C.yellow, label: "needs input" }
      return { glyph: icon("waiting"), color: C.yellow, label: s.kind === "shell" ? "ready" : "waiting" }
    case "exited":
      return { glyph: icon("check"), color: C.dim, label: "finished" }
    case "failed":
      return { glyph: icon("cross"), color: C.red, label: `failed${s.exitCode !== null ? ` (${s.exitCode})` : ""}` }
    case "stopped":
      return { glyph: icon("stopped"), color: C.dim, label: "stopped" }
    case "detached":
      return { glyph: icon("detached"), color: C.faint, label: "detached" }
    case "queued":
      return { glyph: icon("queued"), color: C.dim, label: "queued" }
    case "idle":
      return { glyph: icon("idle"), color: C.faint, label: "idle" }
  }
}

/** put out of sight until a time to come. */
export function isSnoozed(s: SessionInfo): boolean {
  return typeof s.meta.snoozedUntil === "number" && s.meta.snoozedUntil > Date.now()
}

/** a time to come as a clock reading: 5:40 PM, or Tue 5:40 PM when it isn't today. */
export function clockAt(at: number): string {
  const d = new Date(at)
  const time = d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
  return d.toDateString() === new Date().toDateString()
    ? time
    : `${d.toLocaleDateString(undefined, { weekday: "short" })} ${time}`
}

/** held by its usage limit: when that resets, or when arco has it go on (a minute after). */
export function limitLabel(s: SessionInfo): string {
  const r = s.meta.limitReset as { at: number } | null | undefined
  if (!r) return "limited"
  const at = s.meta.resumeAtReset ? r.at + 60_000 : r.at
  if (at <= Date.now()) return s.meta.resumeAtReset ? "limited · resuming" : "limited · has reset"
  return `limited · ${s.meta.resumeAtReset ? "resumes" : "resets"} in ${until(at)}`
}

/** how long until a time to come: 45m, 2h 13m, 3d 4h. */
export function until(at: number, now = Date.now()): string {
  const m = Math.max(1, Math.round((at - now) / 60_000))
  if (m < 60) return `${m}m`
  if (m < 24 * 60) return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`
  return `${Math.floor(m / 1440)}d ${Math.floor((m % 1440) / 60)}h`
}

export function ago(ts: number | null): string {
  if (!ts) return ""
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000))
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.floor(s / 60)}m`
  if (s < 86400) return `${Math.floor(s / 3600)}h`
  return `${Math.floor(s / 86400)}d`
}

export function filetypeOf(path: string): string | undefined {
  const ext = path.split(".").pop()?.toLowerCase()
  const map: Record<string, string> = {
    ts: "typescript",
    tsx: "tsx",
    js: "javascript",
    jsx: "javascript",
    mjs: "javascript",
    json: "json",
    md: "markdown",
    py: "python",
    rs: "rust",
    go: "go",
    zig: "zig",
    css: "css",
    html: "html",
    sh: "bash",
    yml: "yaml",
    yaml: "yaml",
    toml: "toml",
  }
  return ext ? map[ext] : undefined
}

/** split a multi-file patch into one patch per file (the Diff renderable shows one file). */
export function splitPatch(patch: string): { path: string; patch: string }[] {
  if (!patch.trim()) return []
  const parts = patch.split(/^(?=diff --git )/m).filter((p) => p.startsWith("diff --git"))
  return parts.map((p) => {
    const m = p.match(/^diff --git a\/(.+?) b\/(.+)$/m)
    return { path: m?.[2] ?? "?", patch: p }
  })
}

/** `~` for the home folder, and the start cut off when it doesn't fit. */
export function shortPath(p: string, max: number): string {
  const home = os.homedir()
  let s = isInside(home, p) ? "~" + p.slice(home.length) : p
  if (max > 1 && s.length > max) s = "…" + s.slice(s.length - max + 1)
  return s
}
