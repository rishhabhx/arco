/** what the commands share: options read, values printed, tables drawn. */
import type { ArcoClient, DaemonRestart } from "@arco/core/client"
import { ArcoError } from "@arco/core/protocol"
import { paths } from "@arco/core/platform/paths"
import { VERSION } from "@arco/core/version"
import { type AccountStatus, type SessionInfo, AGENT_KINDS, type AgentKind, type TaskType } from "@arco/core/types"
import { isTaskType, TASK_TYPES } from "@arco/core/accounts/profiles"
import type { SessionPref } from "@arco/core/platform/config"

/** 1234567 → 1.2M, as install counts are usually read. */
/**
 * a value flag's text: undefined when it isn't given (or is negated), a usage error when it's given
 * without a value (`arco new --model` at the end of the line).
 */
export function flagText(flags: Record<string, string | boolean>, ...names: string[]): string | undefined {
  for (const name of names) {
    const v = flags[name]
    if (v === undefined || v === false) continue
    if (v === true) throw new ArcoError("missing_argument", `--${name} needs a value.`)
    return v
  }
  return undefined
}

/** an agent flag's value, checked against the agents arco runs. */
export function flagAgent(flags: Record<string, string | boolean>, ...names: string[]): AgentKind | undefined {
  const v = flagText(flags, ...names)
  if (v !== undefined && !AGENT_KINDS.includes(v as AgentKind))
    throw new ArcoError("invalid_arguments", `Unknown agent ${v}. Use one of: ${AGENT_KINDS.join(", ")}.`)
  return v as AgentKind | undefined
}

/** a task type flag's value, checked against the task types. */
export function flagTaskType(flags: Record<string, string | boolean>): TaskType | undefined {
  const v = flagText(flags, "type")
  if (v !== undefined && !isTaskType(v))
    throw new ArcoError(
      "invalid_arguments",
      `Unknown task type ${v}. Use one of: ${TASK_TYPES.map((t) => t.id).join(", ")}.`,
    )
  return v
}

/** an agent flag where "auto" (arco picks) is allowed, and is what nothing given means. */
export function flagAgentOrAuto(flags: Record<string, string | boolean>, ...names: string[]): AgentKind | "auto" {
  return flagText(flags, ...names) === "auto" ? "auto" : (flagAgent(flags, ...names) ?? "auto")
}

export function formatCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}k`
  return String(n)
}

export function out(json: boolean, value: unknown, human: () => string) {
  process.stdout.write(
    json
      ? JSON.stringify(value, null, process.stdout.isTTY ? 2 : 0) + "\n"
      : human() + (human().endsWith("\n") ? "" : "\n"),
  )
}

export const STATUS_GLYPH: Record<string, string> = {
  starting: "…",
  working: "●",
  waiting: "◐",
  exited: "✓",
  failed: "✗",
  stopped: "■",
  detached: "○",
  queued: "…",
  idle: "◌",
}

/** the flag and the words for each session setting. */
export const PREF_FLAGS: Record<SessionPref, string> = {
  continueAfterRestart: "continue-after-restart",
  resumeAtLimitReset: "resume-at-reset",
  notify: "notify",
  watchPr: "watch-pr",
  autoContinue: "auto-continue",
}

export const PREF_LABELS: Record<SessionPref, string> = {
  continueAfterRestart: "continue after arco restarts",
  resumeAtLimitReset: "resume when its usage limit resets",
  notify: "tell you when it needs you",
  watchPr: "watch its pull request",
  autoContinue: "go on elsewhere at its usage limit",
}

/** a pull request in a few words: "2 checks failed", "checks passed", "merged". */
export function prState(p: { state: string; checks: Record<string, string>; mergeable?: string }) {
  if (p.state !== "OPEN") return p.state.toLowerCase()
  const c = Object.values(p.checks)
  const failed = c.filter((x) => x === "failed").length
  const state = failed
    ? `${failed} ${failed === 1 ? "check" : "checks"} failed`
    : !c.length
      ? "no checks"
      : c.every((x) => x === "passed")
        ? "checks passed"
        : "checks running"
  return p.mergeable === "CONFLICTING" ? `${state}, conflicts with its base` : state
}

/**
 * what arco triage asks the user's own agent: read arco's state and logs, find the likely cause,
 * draft an issue without anything private, and change or post nothing without asking.
 */
export function triagePrompt(what: string) {
  const date = new Date().toISOString().slice(0, 10)
  return [
    `You're helping the user find out why arco (a tool that runs coding agents side by side) misbehaved${what ? `: ${what}` : ""}.`,
    `arco ${VERSION} on ${process.platform} ${process.arch}. Its state is in this folder, ${paths.home}:`,
    "- logs/daemon.log: the daemon's log, newest lines last",
    "- arco.db: SQLite, with sessions and events tables (read it with sqlite3 if you have it)",
    "- sessions/<id>/output.log: each session's terminal output",
    "- config.toml: the user's settings",
    "Run these too, and read what they say: arco doctor --json, arco ls --json, arco daemon status --json.",
    `Work out what happened and its likely cause. Then write a draft issue for arco's maintainers into triage-${date}.md in this folder: what happened, the steps that lead to it, what was expected, the arco version and platform, and the log lines that show it. Leave out anything private: email addresses, keys and tokens, file contents, and names in paths.`,
    "Change no file other than that draft, don't stop or restart anything, and don't post the issue anywhere: show the user the draft and ask before you do anything else with it.",
  ].join("\n")
}

/** a time to come as a clock reading: 5:40 AM, or Tue 5:40 AM when it isn't today. */
export function clockAt(at: number) {
  const d = new Date(at)
  const time = d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
  return d.toDateString() === new Date().toDateString()
    ? time
    : `${d.toLocaleDateString(undefined, { weekday: "short" })} ${time}`
}

/** how long until a time to come: 2h 13m, 45m, 3d 4h. */
export function untilAt(at: number) {
  const m = Math.max(1, Math.round((at - Date.now()) / 60000))
  if (m < 60) return `${m}m`
  if (m < 1440) return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`
  return `${Math.floor(m / 1440)}d ${Math.floor((m % 1440) / 60)}h`
}

/** a session held by its usage limit: limited, and when it resets or goes on, where that's known. */
export function limitLabel(s: SessionInfo) {
  const r = s.meta.limitReset as { at: number } | null | undefined
  if (!r) return "limited"
  return `limited, ${s.meta.resumeAtReset ? "resumes" : "resets"} ${clockAt(r.at)}`
}

export function ago(ts: number | null) {
  if (!ts) return "-"
  const s = Math.round((Date.now() - ts) / 1000)
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.round(s / 60)}m`
  if (s < 86400) return `${Math.round(s / 3600)}h`
  return `${Math.round(s / 86400)}d`
}

/** `arco send <id> --keys "1\r"`: \r Enter, \e Escape, \t Tab, \xNN any byte. */
export function decodeKeys(s: string) {
  return s
    .replace(/\\x([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\r/g, "\r")
    .replace(/\\e/g, "\x1b")
    .replace(/\\t/g, "\t")
}

export function repoName(p: string | null) {
  return p ? p.split(/[\\/]/).filter(Boolean).pop()! : "-"
}

/** "you@x.com · team" / "not signed in" / "unknown": who an account is signed in as. */
/** a secret: piped in, or typed at a prompt (on stderr) that doesn't show it. */
export async function readSecret(prompt: string): Promise<string> {
  if (!process.stdin.isTTY) return (await new Response(Bun.stdin.stream()).text()).trim()
  process.stderr.write(prompt)
  const stdin = process.stdin
  return new Promise((resolve, reject) => {
    let v = ""
    const done = (err?: Error) => {
      stdin.off("data", on)
      stdin.setRawMode(false)
      stdin.pause()
      process.stderr.write("\n")
      if (err) reject(err)
      else resolve(v.replace(/\x1b\[20[01]~/g, "").trim())
    }
    const on = (d: Buffer | string) => {
      for (const ch of String(d)) {
        if (ch === "\r" || ch === "\n") return done()
        if (ch === "\x03") return done(new ArcoError("cancelled", "Cancelled; no key was saved."))
        if (ch === "\x7f" || ch === "\b") v = v.slice(0, -1)
        else if (ch >= " ") v += ch
      }
    }
    stdin.setRawMode(true)
    stdin.setEncoding("utf8")
    stdin.on("data", on)
    stdin.resume()
  })
}

export function signedInAs(st: AccountStatus | undefined): string {
  if (!st || st.signedIn === null) return "unknown"
  if (!st.signedIn) return "not signed in"
  return [st.email ?? st.method ?? "signed in", st.plan].filter(Boolean).join(" · ")
}

/** the agent, with its account when it isn't the default one: claude@work. */
export function agentLabel(s: SessionInfo) {
  return `${s.agent}${s.accountId && !s.accountId.endsWith(":default") ? `@${s.accountId.split(":")[1]}` : ""}`
}

export function sessionRow(s: SessionInfo) {
  const snoozed =
    typeof s.meta.snoozedUntil === "number" && s.meta.snoozedUntil > Date.now()
      ? `, snoozed until ${clockAt(s.meta.snoozedUntil)}`
      : ""
  const status =
    (s.done
      ? "done"
      : s.meta.blocker === "usage limit"
        ? limitLabel(s)
        : s.attention
          ? `${s.status}:${s.attention}`
          : s.status) + snoozed
  const changed = s.meta.changed as { files: number; plus: number; minus: number } | undefined
  return [
    s.id,
    `${STATUS_GLYPH[s.status] ?? "?"} ${status}`,
    agentLabel(s),
    s.kind === "external" ? String(s.meta.where ?? "outside arco") : "arco",
    repoName(s.repoPath),
    s.branch ?? (s.kind === "review" ? "(review)" : "-"),
    changed ? `+${changed.plus} -${changed.minus}` : "",
    s.attached ? `${s.attached}⧉` : "",
    ago(s.lastActivityAt ?? s.updatedAt),
    s.title,
  ]
}

export function table(rows: string[][], header: string[]) {
  if (!process.stdout.isTTY) return [header, ...rows].map((r) => r.join("\t")).join("\n")
  const all = [header, ...rows]
  const widths = header.map((_, i) => Math.max(...all.map((r) => (r[i] ?? "").length)))
  return all.map((r) => r.map((c, i) => (i === r.length - 1 ? c : c.padEnd(widths[i]!))).join("  ")).join("\n")
}

/**
 * a bordered table for a terminal, tab-separated when stdout isn't one. the last column is cut
 * to the terminal's width, so a long one never wraps the borders.
 */
export function boxTable(rows: string[][], header: string[]) {
  if (!process.stdout.isTTY) return [header, ...rows].map((r) => r.join("\t")).join("\n")
  const all = [header, ...rows]
  const widths = header.map((_, i) => Math.max(...all.map((r) => (r[i] ?? "").length)))
  // every column takes its width plus a space either side and a border; one more border closes it.
  // one column is left spare: a line that fills the terminal exactly wraps early in some consoles.
  const last = widths.length - 1
  const room = (process.stdout.columns || 80) - widths.slice(0, last).reduce((n, w) => n + w + 3, 0) - 5
  widths[last] = Math.max(Math.min(widths[last]!, room), header[last]!.length)
  const cell = (s: string, w: number) => (s.length > w ? s.slice(0, w - 1) + "…" : s.padEnd(w))
  const rule = (l: string, m: string, r: string) => l + widths.map((w) => "─".repeat(w + 2)).join(m) + r
  const row = (r: string[]) => "│" + widths.map((w, i) => ` ${cell(r[i] ?? "", w)} `).join("│") + "│"
  return [rule("╭", "┬", "╮"), row(header), rule("├", "┼", "┤"), ...rows.map(row), rule("╰", "┴", "╯")].join("\n")
}

/** agents a daemon ran, by id, agent, project and task. */
export function agentTable(sessions: SessionInfo[]) {
  return boxTable(
    sessions.map((s) => [s.id, agentLabel(s), repoName(s.repoPath ?? s.worktreePath), s.title]),
    ["ID", "AGENT", "PROJECT", "TASK"],
  )
}

/** what a restart did: the version that runs now, and which of the old daemon's agents continue. */
export function restartText(r: DaemonRestart) {
  const lines = [`arco daemon ${r.before ? "restarted" : "started"} (arco ${r.version}, pid ${r.pid}).`]
  const c = r.continued.length
  const d = r.detached.length
  if (c)
    lines.push(
      `${c === 1 ? "This agent continues where it was" : `These ${c} agents continue where they were`}:`,
      agentTable(r.continued),
    )
  if (d) {
    lines.push(
      `${d === 1 ? "This agent stays" : `These ${d} agents stay`} detached:`,
      boxTable(
        r.detached.map((s) => [
          s.id,
          agentLabel(s),
          repoName(s.repoPath ?? s.worktreePath),
          String(s.meta.notContinued ?? "nothing was saved to continue it"),
        ]),
        ["ID", "AGENT", "PROJECT", "WHY"],
      ),
      `Resume ${d === 1 ? "it" : "one"}: arco resume ${d === 1 ? r.detached[0]!.id : "<id>"}`,
    )
  }
  return lines.join("\n")
}

/** what a command gets: the daemon connection, its arguments and options, and whether to print JSON. */
export interface Ctx {
  c: ArcoClient
  rest: string[]
  flags: Record<string, string | boolean>
  json: boolean
  cmd: string
  argv: string[]
}
/** a command that connects to the daemon itself, if it needs it. */
export type OfflineCtx = Omit<Ctx, "c">
export type Command = (x: Ctx) => Promise<number>
export type OfflineCommand = (x: OfflineCtx) => Promise<number>
/** a command module: its commands by name (aliases included). */
export interface CommandModule {
  commands: Record<string, Command>
  offline: Record<string, OfflineCommand>
}
