/**
 * the latest threads, for a phone's home screen: there the sidebar is folded away, and the page would otherwise be a
 * composer in an empty screen. the ones that need you come first.
 */
import type { SessionInfo } from "@arco/core/types"
import type { HostView } from "@arco/client"
import { ChevronRight } from "lucide-react"
import { baseName, needOf, projectPathOf, statusText, titleOf } from "../../lib/session.ts"
import { navigate, threadPath } from "../../router.ts"
import { cn } from "../../ui/cn.ts"
import { RelativeTime } from "../../ui/misc.tsx"

const DOT: Record<ReturnType<typeof needOf>, string> = {
  you: "bg-warning",
  working: "bg-primary animate-pulse",
  failed: "bg-destructive",
  done: "bg-muted-foreground/40",
  idle: "bg-muted-foreground/40",
}

export function RecentThreads({
  threads,
  limit = 5,
  className,
}: {
  threads: { host: HostView; session: SessionInfo }[]
  limit?: number
  className?: string
}) {
  const at = (s: SessionInfo) => s.lastActivityAt ?? s.updatedAt
  const shown = [...threads]
    .sort(
      (a, b) =>
        Number(needOf(b.session) === "you") - Number(needOf(a.session) === "you") || at(b.session) - at(a.session),
    )
    .slice(0, limit)
  if (shown.length === 0) return null
  return (
    <section className={cn("w-full", className)}>
      <h2 className="mb-1.5 px-1 text-xs font-medium text-muted-foreground">Recent threads</h2>
      <ul className="overflow-hidden rounded-xl border bg-card">
        {shown.map(({ host, session: s }) => (
          <li key={`${host.host.hostId}/${s.id}`} className="border-b last:border-b-0">
            <button
              type="button"
              onClick={() => navigate(threadPath(host.host.hostId, s.id))}
              className="flex w-full items-center gap-3 px-3 py-2.5 text-left active:bg-accent"
            >
              <span className={cn("size-2 shrink-0 rounded-full", DOT[needOf(s)])} />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm">{titleOf(s)}</span>
                <span className="block truncate text-xs text-muted-foreground">
                  {baseName(projectPathOf(s))} · {statusText(s)} · <RelativeTime at={at(s)} />
                </span>
              </span>
              <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
            </button>
          </li>
        ))}
      </ul>
    </section>
  )
}
