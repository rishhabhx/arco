/** a thread's state at a glance: spinning while working, a ring when it needs you, a check when done. */
import type { SessionInfo } from "@arco/core/types"
import { CircleAlert, CircleCheck, CircleDot, Loader2 } from "lucide-react"
import { needOf } from "../lib/session.ts"
import { cn } from "../ui/cn.ts"

export function StatusIcon({ s, className }: { s: SessionInfo; className?: string }) {
  const need = needOf(s)
  const c = cn("size-3.5 shrink-0", className)
  switch (need) {
    case "working":
      return <Loader2 className={cn(c, "animate-spin text-info")} />
    case "you":
      return (
        <span className={cn(c, "relative inline-flex items-center justify-center")}>
          <span className="absolute inline-flex size-2.5 animate-ping rounded-full bg-warning/50" />
          <span className="relative inline-flex size-2 rounded-full bg-warning" />
        </span>
      )
    case "failed":
      return <CircleAlert className={cn(c, "text-destructive")} />
    case "done":
      return <CircleCheck className={cn(c, "text-success/80")} />
    default:
      return <CircleDot className={cn(c, "text-muted-foreground/60")} />
  }
}

export function DiffStatLabel({ plus, minus, className }: { plus: number; minus: number; className?: string }) {
  return (
    <span className={cn("font-mono text-[11px] tabular-nums", className)}>
      <span className="text-success">+{plus}</span> <span className="text-destructive">−{minus}</span>
    </span>
  )
}
