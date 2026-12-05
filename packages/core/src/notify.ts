/**
 * Telling the user when an agent needs them: what counts (a session's change of state), the words
 * for it, and the ways it reaches them: a desktop notification (a hidden helper per platform), and,
 * only when the user configured one, an ntfy topic or a webhook (that sends the session's title
 * and what it needs to the address they gave).
 */
import type { SessionInfo } from "./types.ts"

/** What happened that needs the user, or that they wait on. */
export type NotifyKind = "approval" | "input" | "failed" | "finished" | "limit" | "pr"
export const NOTIFY_KINDS: NotifyKind[] = ["approval", "input", "failed", "finished", "limit", "pr"]

export interface Notice {
  id: string
  kind: NotifyKind
  agent: string
  title: string
  project: string | null
  /** One line: what it needs, or what happened. */
  text: string
  at: number
}

/**
 * What a session's change of state tells the user, or null. Only a change counts: a session that
 * still needs approval is not news again.
 */
export function noticeKind(prev: Pick<SessionInfo, "status" | "attention" | "meta">, next: Pick<SessionInfo, "status" | "attention" | "meta" | "kind">): NotifyKind | null {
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
  // A turn ended: it waits for the next instruction.
  if (prev.status === "working" && next.status === "waiting" && !next.attention) return "finished"
  return null
}

/** The words for a notice: "claude needs approval · fix the login test". */
export function noticeText(s: Pick<SessionInfo, "agent" | "title" | "meta">, kind: NotifyKind, clock: (at: number) => string = defaultClock): string {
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
            ? `hit its usage limit${r ? (s.meta.resumeAtReset ? `; goes on at ${clock(r.at + 60_000)}` : `; resets ${clock(r.at)}`) : ""}`
            : kind === "pr"
              ? "has news on its pull request"
              : "finished its turn"
  return `${s.agent} ${what}`
}

function defaultClock(at: number) {
  return new Date(at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
}

/**
 * Several notices as one notification: the first one's words, or how many agents and what they
 * need. Titles stay out of the heading; they're the body.
 */
export function summarize(notices: Notice[]): { title: string; body: string } {
  const sessions = [...new Set(notices.map((n) => n.id))]
  if (sessions.length === 1) {
    // One session: its most pressing news leads, the rest follows.
    const [n, ...rest] = [...notices].sort((a, b) => URGENCY.indexOf(a.kind) - URGENCY.indexOf(b.kind))
    return { title: `arco · ${n!.text}`, body: [`${n!.title}${n!.project ? ` (${n!.project})` : ""}`, ...rest.map((r) => r.text)].join("\n") }
  }
  const needs = new Set(notices.filter((n) => n.kind !== "finished").map((n) => n.id)).size
  const title = needs ? `arco · ${needs === sessions.length ? sessions.length : `${needs} of ${sessions.length}`} agents need you` : `arco · ${sessions.length} agents finished their turns`
  return { title, body: notices.map((n) => `${n.text}: ${n.title}`).join("\n") }
}

/** Which news leads when one session has several. */
const URGENCY: NotifyKind[] = ["approval", "input", "failed", "limit", "pr", "finished"]

/**
 * The command that shows a desktop notification, with the words in its environment (never in the
 * command line, where a shell might read them). Null where arco knows no way.
 */
export function desktopCommand(platform: NodeJS.Platform, title: string, body: string, has: (bin: string) => boolean): { argv: string[]; env: Record<string, string> } | null {
  const env = { ARCO_NOTIFY_TITLE: title, ARCO_NOTIFY_BODY: body }
  if (platform === "win32") {
    // Windows PowerShell 5.1 projects the toast API (PowerShell 7 doesn't); its own app id needs no
    // registration, so the toast shows as from Windows PowerShell.
    const script = [
      "$ErrorActionPreference = 'Stop'",
      "[void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]",
      "[void][Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom, ContentType = WindowsRuntime]",
      "$t = [System.Security.SecurityElement]::Escape($env:ARCO_NOTIFY_TITLE)",
      "$b = [System.Security.SecurityElement]::Escape($env:ARCO_NOTIFY_BODY)",
      "$x = New-Object Windows.Data.Xml.Dom.XmlDocument",
      "$x.LoadXml(\"<toast><visual><binding template='ToastGeneric'><text>$t</text><text>$b</text></binding></visual></toast>\")",
      "$app = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'",
      "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($app).Show([Windows.UI.Notifications.ToastNotification]::new($x))",
    ].join("; ")
    return { argv: ["powershell.exe", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script], env }
  }
  if (platform === "darwin") {
    return { argv: ["osascript", "-e", "display notification (system attribute \"ARCO_NOTIFY_BODY\") with title (system attribute \"ARCO_NOTIFY_TITLE\")"], env }
  }
  // notify-send takes the words as arguments: no shell reads them.
  if (has("notify-send")) return { argv: ["notify-send", "--app-name=arco", title, body], env }
  return null
}

/** An ntfy message: the body is the text, the rest goes in headers. */
export function ntfyRequest(url: string, n: { title: string; body: string }, urgent: boolean): { url: string; init: RequestInit } {
  return {
    url,
    init: {
      method: "POST",
      body: n.body,
      headers: { Title: asciiHeader(n.title), Tags: urgent ? "warning" : "white_check_mark", Priority: urgent ? "high" : "default" },
    },
  }
}

/** Headers must be ASCII: anything else becomes "?". */
function asciiHeader(s: string) {
  return s.replace(/[^\x20-\x7e]/g, "?")
}
