/** small shared pieces: keys, spinner, status dot, relative time, empty states. */
import { Loader2 } from "lucide-react"
import { type ReactNode, useEffect, useState } from "react"
import { cn } from "./cn.ts"

export const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform)
export const MOD = isMac ? "⌘" : "Ctrl"

export function Kbd({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <kbd
      className={cn(
        "inline-flex h-5 min-w-5 items-center justify-center rounded border bg-muted px-1 font-sans text-[11px] font-medium text-muted-foreground",
        className,
      )}
    >
      {children}
    </kbd>
  )
}

export function Spinner({ className }: { className?: string }) {
  return <Loader2 className={cn("size-4 animate-spin text-muted-foreground", className)} />
}

export function ago(t: number | null | undefined, now = Date.now()): string {
  if (!t) return ""
  const s = Math.max(0, Math.round((now - t) / 1000))
  if (s < 45) return "now"
  if (s < 3600) return `${Math.round(s / 60)}m`
  if (s < 86400) return `${Math.round(s / 3600)}h`
  if (s < 86400 * 30) return `${Math.round(s / 86400)}d`
  return new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric" })
}

let tick = 0
const tickers = new Set<() => void>()
setInterval(() => {
  tick++
  for (const f of tickers) f()
}, 30_000)

/** a time as "5m", kept current. */
export function RelativeTime({ at, className }: { at: number | null | undefined; className?: string }) {
  const [, set] = useState(tick)
  useEffect(() => {
    const f = () => set(tick)
    tickers.add(f)
    return () => {
      tickers.delete(f)
    }
  }, [])
  if (!at) return null
  return (
    <time className={className} dateTime={new Date(at).toISOString()} title={new Date(at).toLocaleString()}>
      {ago(at)}
    </time>
  )
}

export function Empty({ icon, title, children }: { icon?: ReactNode; title: string; children?: ReactNode }) {
  return (
    <div className="m-auto flex max-w-sm flex-col items-center px-6 py-12 text-center">
      {icon && <div className="mb-3 text-muted-foreground [&_svg]:size-8">{icon}</div>}
      <p className="font-medium">{title}</p>
      {children && <div className="mt-1.5 text-sm text-muted-foreground">{children}</div>}
    </div>
  )
}
