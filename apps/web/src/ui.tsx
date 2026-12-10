/** small pieces every screen uses: status, time, the connection's state, buttons. */
import type { ReactNode } from "react"
import type { SessionInfo } from "@arco/core/types"
import type { ConnectionState } from "@arco/client"

export type Need = "you" | "working" | "idle" | "done"

/** what a session needs, for sorting and colour: you (it waits on you), working, idle, done. */
export function needOf(s: SessionInfo): Need {
  if (s.status === "waiting" || s.attention) return "you"
  if (s.status === "working" || s.status === "starting") return "working"
  if (s.done || s.status === "exited" || s.status === "stopped" || s.status === "failed") return "done"
  return "idle"
}

export function statusText(s: SessionInfo): string {
  const blocker = typeof s.meta.blocker === "string" ? s.meta.blocker : null
  if (blocker) return `waiting: ${blocker}`
  if (s.attention === "permission") return "asks permission"
  if (s.attention === "input") return "waits for you"
  if (s.attention === "error") return "hit an error"
  return s.status
}

const DOT: Record<Need, string> = {
  you: "bg-amber-400",
  working: "bg-emerald-400 animate-pulse",
  idle: "bg-zinc-500",
  done: "bg-zinc-700",
}

export function Dot({ need }: { need: Need }) {
  return <span className={`inline-block size-2.5 shrink-0 rounded-full ${DOT[need]}`} />
}

export function ago(t: number | null | undefined): string {
  if (!t) return ""
  const s = Math.max(0, Math.round((Date.now() - t) / 1000))
  if (s < 60) return "now"
  if (s < 3600) return `${Math.round(s / 60)}m`
  if (s < 86400) return `${Math.round(s / 3600)}h`
  return `${Math.round(s / 86400)}d`
}

export function ConnBadge({ state, label }: { state: ConnectionState; label: string }) {
  const tone =
    state.phase === "live"
      ? "text-emerald-300 border-emerald-900/60 bg-emerald-950/40"
      : state.phase === "unauthorized"
        ? "text-red-300 border-red-900/60 bg-red-950/40"
        : "text-amber-300 border-amber-900/60 bg-amber-950/40"
  const what =
    state.phase === "live"
      ? "live"
      : state.phase === "connecting"
        ? "connecting"
        : state.phase === "unauthorized"
          ? "not paired"
          : "offline"
  return (
    <span title={state.error ?? undefined} className={`rounded-full border px-2 py-0.5 text-xs ${tone}`}>
      {label} · {what}
    </span>
  )
}

export function Button({
  children,
  onClick,
  tone = "plain",
  disabled,
  type = "button",
}: {
  children: ReactNode
  onClick?: () => void
  tone?: "plain" | "primary" | "danger"
  disabled?: boolean
  type?: "button" | "submit"
}) {
  const t =
    tone === "primary"
      ? "bg-emerald-500 text-black hover:bg-emerald-400"
      : tone === "danger"
        ? "bg-red-500/90 text-white hover:bg-red-400"
        : "bg-zinc-800 text-zinc-100 hover:bg-zinc-700"
  return (
    <button
      type={type}
      disabled={disabled}
      onClick={onClick}
      className={`rounded-lg px-3 py-2 text-sm font-medium transition disabled:opacity-40 ${t}`}
    >
      {children}
    </button>
  )
}

export function Header({ children, back }: { children: ReactNode; back?: () => void }) {
  return (
    <header className="safe-top sticky top-0 z-10 border-b border-zinc-800/80 bg-[#0b0d10]/95 backdrop-blur">
      <div className="flex min-h-12 items-center gap-2 px-3">
        {back && (
          <button type="button" onClick={back} className="-ml-1 rounded-lg px-2 py-1 text-zinc-400 hover:text-white">
            ‹
          </button>
        )}
        {children}
      </div>
    </header>
  )
}
