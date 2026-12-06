/**
 * telling the user when an agent needs them: what counts (a session's change of state), the words
 * for it, and the ways it reaches them: a desktop notification (a hidden helper per platform), and,
 * only when the user configured one, an ntfy topic or a webhook (that sends the session's title
 * and what it needs to the address they gave).
 */
import path from "node:path"
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs"
import type { SessionInfo } from "../types.ts"
import { paths } from "./paths.ts"
import { ICON_PNG } from "./icon.ts"

/** what happened that needs the user, or that they wait on. */
export type NotifyKind = "approval" | "input" | "failed" | "finished" | "limit" | "pr"
export const NOTIFY_KINDS: NotifyKind[] = ["approval", "input", "failed", "finished", "limit", "pr"]

export interface Notice {
  id: string
  kind: NotifyKind
  agent: string
  title: string
  project: string | null
  /** one line: what it needs, or what happened. */
  text: string
  at: number
}

/**
 * what a session's change of state tells the user, or null. only a change counts: a session that
 * still needs approval is not news again.
 */
export function noticeKind(
  prev: Pick<SessionInfo, "status" | "attention" | "meta">,
  next: Pick<SessionInfo, "status" | "attention" | "meta" | "kind">,
): NotifyKind | null {
  if (next.kind === "external" || next.kind === "login") return null
  const limited = (s: typeof prev) => s.meta.blocker === "usage limit"
  if (limited(next) && !limited(prev)) return "limit"
  if (next.attention && next.attention !== prev.attention) {
    if (next.attention === "permission") return "approval"
    if (next.attention === "error") return "failed"
    if (!limited(next)) return "input"
    return null
  }
  if (next.status === "failed" && prev.status !== "failed") return "failed"
  // a turn ended: it waits for the next instruction.
  if (prev.status === "working" && next.status === "waiting" && !next.attention) return "finished"
  return null
}

/** the words for a notice: "claude needs approval · fix the login test". */
export function noticeText(
  s: Pick<SessionInfo, "agent" | "title" | "meta">,
  kind: NotifyKind,
  clock: (at: number) => string = defaultClock,
): string {
  const r = s.meta.limitReset as { at: number } | null | undefined
  const what =
    kind === "approval"
      ? "needs your approval"
      : kind === "input"
        ? s.meta.blocker
          ? `needs you: ${String(s.meta.blocker)}`
          : "needs your input"
        : kind === "failed"
          ? "failed"
          : kind === "limit"
            ? `hit its usage limit${s.meta.autoContinuing ? "; going on with another account" : r ? (s.meta.resumeAtReset ? `; goes on at ${clock(r.at + 60_000)}` : `; resets ${clock(r.at)}`) : ""}`
            : kind === "pr"
              ? "has news on its pull request"
              : "finished its turn"
  return `${s.agent} ${what}`
}

function defaultClock(at: number) {
  return new Date(at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
}

/**
 * several notices as one notification: the first one's words, or how many agents and what they
 * need. titles stay out of the heading; they're the body.
 */
export function summarize(notices: Notice[]): { title: string; body: string } {
  const sessions = [...new Set(notices.map((n) => n.id))]
  if (sessions.length === 1) {
    // one session: its most pressing news leads, the rest follows.
    const [n, ...rest] = [...notices].sort((a, b) => URGENCY.indexOf(a.kind) - URGENCY.indexOf(b.kind))
    return {
      title: `arco · ${n!.text}`,
      body: [`${n!.title}${n!.project ? ` (${n!.project})` : ""}`, ...rest.map((r) => r.text)].join("\n"),
    }
  }
  const needs = new Set(notices.filter((n) => n.kind !== "finished").map((n) => n.id)).size
  const title = needs
    ? `arco · ${needs === sessions.length ? sessions.length : `${needs} of ${sessions.length}`} agents need you`
    : `arco · ${sessions.length} agents finished their turns`
  return { title, body: notices.map((n) => `${n.text}: ${n.title}`).join("\n") }
}

/** which news leads when one session has several. */
const URGENCY: NotifyKind[] = ["approval", "input", "failed", "limit", "pr", "finished"]

/**
 * the command that shows a desktop notification, with the words in its environment (never in the
 * command line, where a shell might read them). null where arco knows no way.
 */
export function desktopCommand(
  platform: NodeJS.Platform,
  title: string,
  body: string,
  has: (bin: string) => boolean,
  icon: string | null = null,
): { argv: string[]; env: Record<string, string> } | null {
  // where the system shows who it's from (arco code, with its icon), the title doesn't say it again.
  const named = platform === "win32" || platform === "linux" ? title.replace(/^arco · /, "") : title
  const env: Record<string, string> = { ARCO_NOTIFY_TITLE: named, ARCO_NOTIFY_BODY: body }
  if (platform === "win32") {
    // Windows PowerShell 5.1 projects the toast API (PowerShell 7 doesn't). a toast is shown under
    // an app id, and Windows names it from the id's key in the user's registry: arco registers its
    // own (its name and icon) rather than borrowing PowerShell's.
    if (icon) env.ARCO_NOTIFY_ICON = icon
    const script = [
      "$ErrorActionPreference = 'Stop'",
      `$id = '${APP_ID}'`,
      "$k = 'HKCU:\\Software\\Classes\\AppUserModelId\\' + $id",
      "if (-not (Test-Path $k)) { New-Item -Path $k -Force | Out-Null }",
      `Set-ItemProperty -Path $k -Name DisplayName -Value '${APP_NAME}'`,
      "if ($env:ARCO_NOTIFY_ICON) { Set-ItemProperty -Path $k -Name IconUri -Value $env:ARCO_NOTIFY_ICON }",
      "[void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]",
      "[void][Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom, ContentType = WindowsRuntime]",
      "$t = [System.Security.SecurityElement]::Escape($env:ARCO_NOTIFY_TITLE)",
      "$b = [System.Security.SecurityElement]::Escape($env:ARCO_NOTIFY_BODY)",
      "$x = New-Object Windows.Data.Xml.Dom.XmlDocument",
      "$x.LoadXml(\"<toast><visual><binding template='ToastGeneric'><text>$t</text><text>$b</text></binding></visual></toast>\")",
      "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($id).Show([Windows.UI.Notifications.ToastNotification]::new($x))",
    ].join("; ")
    return {
      argv: ["powershell.exe", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script],
      env,
    }
  }
  if (platform === "darwin") {
    // macOS names a notification after the app that posts it, and osascript has none of its own:
    // it shows as Script Editor's, so the title says arco.
    return {
      argv: [
        "osascript",
        "-e",
        'display notification (system attribute "ARCO_NOTIFY_BODY") with title (system attribute "ARCO_NOTIFY_TITLE")',
      ],
      env,
    }
  }
  // notify-send takes the words as arguments: no shell reads them.
  if (has("notify-send"))
    return { argv: ["notify-send", `--app-name=${APP_NAME}`, ...(icon ? [`--icon=${icon}`] : []), named, body], env }
  return null
}

/** the name notifications show as from, and the id Windows keeps it under. */
export const APP_NAME = "arco code"
export const APP_ID = "arcocode.arco"

/** arco's icon as a file the system can show (~/.arco/icon.png), written when missing or changed. */
export function notifyIcon(file = path.join(paths.home, "icon.png")): string | null {
  try {
    const bytes = Buffer.from(ICON_PNG, "base64")
    if (!existsSync(file) || statSync(file).size !== bytes.length) {
      mkdirSync(path.dirname(file), { recursive: true })
      writeFileSync(file, bytes)
    }
    return file
  } catch {
    return null
  }
}

/** an ntfy message: the body is the text, the rest goes in headers. */
export function ntfyRequest(
  url: string,
  n: { title: string; body: string },
  urgent: boolean,
): { url: string; init: RequestInit } {
  return {
    url,
    init: {
      method: "POST",
      body: n.body,
      headers: {
        Title: asciiHeader(n.title),
        Tags: urgent ? "warning" : "white_check_mark",
        Priority: urgent ? "high" : "default",
      },
    },
  }
}

/** headers must be ASCII: anything else becomes "?". */
function asciiHeader(s: string) {
  return s.replace(/[^\x20-\x7e]/g, "?")
}
