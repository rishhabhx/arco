/** what happened across every host this week: reviews asked for and back, merges, pull requests; by day. */
import type { HostView } from "@arco/client"
import { Eye, GitMerge, GitPullRequest, History, ScanSearch } from "lucide-react"
import { type ReactNode, useEffect, useState } from "react"
import { titleOf } from "../lib/session.ts"
import { navigate, threadPath } from "../router.ts"
import { useWorkspace } from "../state.ts"
import { Empty, Spinner } from "../ui/misc.tsx"
import { Page } from "./Page.tsx"

type Event = {
  sessionId: string
  ts: number
  type: "review_requested" | "review_ready" | "merge" | "pr"
  verdict?: string | null
  status?: string | null
}
type Item = Event & { host: HostView }

const WEEK = 7 * 24 * 3600_000

function describe(e: Event): { icon: ReactNode; text: string } {
  switch (e.type) {
    case "review_requested":
      return { icon: <ScanSearch />, text: "Review asked for" }
    case "review_ready":
      return {
        icon: <Eye />,
        text:
          e.verdict === "approve"
            ? "Review approved"
            : e.verdict === "changes_requested"
              ? "Review asked for changes"
              : "Review back",
      }
    case "merge":
      return {
        icon: <GitMerge />,
        text: e.status === "conflict" ? "Merge hit conflicts" : e.status === "failed" ? "Merge failed" : "Merged",
      }
    default:
      return { icon: <GitPullRequest />, text: e.status ? `Pull request ${e.status}` : "Pull request" }
  }
}

export function Activity({ onMenu }: { onMenu?: () => void }) {
  const { hosts, threads } = useWorkspace()
  const [items, setItems] = useState<Item[] | null>(null)
  const ids = hosts.map((h) => h.host.hostId).join(",")
  // biome-ignore lint/correctness/useExhaustiveDependencies: asked again when the set of hosts changes
  useEffect(() => {
    let gone = false
    const since = Date.now() - WEEK
    Promise.all(
      hosts.map((h) =>
        h.conn
          .request("activity.events", { since })
          .then((r) => (r as Event[]).map((e) => ({ ...e, host: h })))
          .catch(() => [] as Item[]),
      ),
    ).then((all) => !gone && setItems(all.flat().sort((a, b) => b.ts - a.ts)))
    return () => {
      gone = true
    }
  }, [ids])
  const titles = new Map(threads.map((t) => [`${t.host.host.hostId}:${t.session.id}`, titleOf(t.session)]))
  const days = new Map<string, Item[]>()
  for (const e of items ?? []) {
    const d = new Date(e.ts).toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric" })
    days.set(d, [...(days.get(d) ?? []), e])
  }
  return (
    <Page title="Activity" onMenu={onMenu}>
      {!items ? (
        <div className="flex justify-center">
          <Spinner />
        </div>
      ) : items.length === 0 ? (
        <Empty icon={<History />} title="Nothing this week">
          Reviews, merges and pull requests across your threads show here.
        </Empty>
      ) : (
        [...days].map(([day, list]) => (
          <section key={day} className="mb-6">
            <h2 className="mb-2 text-xs font-medium text-muted-foreground">{day}</h2>
            <div className="divide-y rounded-xl border bg-card">
              {list.map((e) => {
                const d = describe(e)
                return (
                  <button
                    key={`${e.host.host.hostId}:${e.sessionId}:${e.ts}:${e.type}`}
                    type="button"
                    onClick={() => navigate(threadPath(e.host.host.hostId, e.sessionId))}
                    className="flex w-full items-center gap-3 px-4 py-2.5 text-left hover:bg-accent/40"
                  >
                    <span className="shrink-0 text-muted-foreground [&_svg]:size-4">{d.icon}</span>
                    <span className="w-44 shrink-0 text-[13px]">{d.text}</span>
                    <span className="min-w-0 flex-1 truncate text-[13px] text-muted-foreground">
                      {titles.get(`${e.host.host.hostId}:${e.sessionId}`) ?? e.sessionId}
                    </span>
                    <span className="shrink-0 text-xs text-muted-foreground">
                      {new Date(e.ts).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}
                    </span>
                  </button>
                )
              })}
            </div>
          </section>
        ))
      )}
    </Page>
  )
}
