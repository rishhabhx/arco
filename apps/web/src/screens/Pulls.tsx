/** every pull request arco's threads opened or watch, on every host: open ones first, with their checks. */
import {
  CircleCheck,
  CircleDot,
  CircleX,
  ExternalLink,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  Loader,
} from "lucide-react"
import { useState } from "react"
import { prsOf, titleOf } from "../lib/session.ts"
import { navigate, threadPath } from "../router.ts"
import { useWorkspace } from "../state.ts"
import { cn } from "../ui/cn.ts"
import { Empty, RelativeTime } from "../ui/misc.tsx"
import { Page } from "./Page.tsx"

const FILTERS = [
  { id: "open", label: "Open" },
  { id: "merged", label: "Merged" },
  { id: "closed", label: "Closed" },
] as const

export function Pulls({ onMenu }: { onMenu?: () => void }) {
  const { threads } = useWorkspace()
  const [filter, setFilter] = useState<"open" | "merged" | "closed">("open")
  const rows = threads
    .flatMap((t) => prsOf(t.session).map((pr) => ({ ...t, pr })))
    .filter((r) => r.pr.state.toLowerCase() === filter)
    .sort(
      (a, b) => (b.session.lastActivityAt ?? b.session.updatedAt) - (a.session.lastActivityAt ?? a.session.updatedAt),
    )
  return (
    <Page
      title="Pull requests"
      onMenu={onMenu}
      right={
        <div className="flex rounded-lg border p-0.5">
          {FILTERS.map((f) => (
            <button
              key={f.id}
              type="button"
              onClick={() => setFilter(f.id)}
              className={cn(
                "h-6 rounded-md px-2.5 text-xs",
                filter === f.id ? "bg-accent" : "text-muted-foreground hover:text-foreground",
              )}
            >
              {f.label}
            </button>
          ))}
        </div>
      }
    >
      {rows.length === 0 ? (
        <Empty icon={<GitPullRequest />} title={`No ${filter} pull requests`}>
          A thread's pull request shows here once it opens one, or arco watches one for it.
        </Empty>
      ) : (
        <div className="divide-y rounded-xl border bg-card">
          {rows.map(({ host, session, pr }) => {
            const Icon =
              pr.state === "MERGED" ? GitMerge : pr.state === "CLOSED" ? GitPullRequestClosed : GitPullRequest
            return (
              <div
                key={`${host.host.hostId}:${session.id}:${pr.repo}:${pr.number}`}
                className="flex items-center gap-3 px-4 py-3"
              >
                <Icon
                  className={cn(
                    "size-4 shrink-0",
                    pr.state === "MERGED"
                      ? "text-[oklch(0.6_0.2_300)]"
                      : pr.state === "CLOSED"
                        ? "text-destructive"
                        : pr.draft
                          ? "text-muted-foreground"
                          : "text-success",
                  )}
                />
                <button
                  type="button"
                  onClick={() => navigate(threadPath(host.host.hostId, session.id))}
                  className="min-w-0 flex-1 text-left"
                >
                  <div className="truncate text-sm">
                    {titleOf(session)} <span className="text-muted-foreground">#{pr.number}</span>
                  </div>
                  <div className="mt-0.5 flex items-center gap-2 text-xs text-muted-foreground">
                    <span className="truncate">{pr.repo || session.branch}</span>
                    {pr.draft && <span>draft</span>}
                    {pr.mergeable === "CONFLICTING" && <span className="text-destructive">conflicts</span>}
                    <span>
                      <RelativeTime at={session.lastActivityAt ?? session.updatedAt} />
                    </span>
                  </div>
                </button>
                <div className="flex shrink-0 items-center gap-2 text-xs">
                  {pr.checks.failed > 0 && (
                    <span className="flex items-center gap-1 text-destructive">
                      <CircleX className="size-3.5" /> {pr.checks.failed}
                    </span>
                  )}
                  {pr.checks.pending > 0 && (
                    <span className="flex items-center gap-1 text-warning">
                      <Loader className="size-3.5" /> {pr.checks.pending}
                    </span>
                  )}
                  {pr.checks.passed > 0 && (
                    <span className="flex items-center gap-1 text-success">
                      <CircleCheck className="size-3.5" /> {pr.checks.passed}
                    </span>
                  )}
                  {pr.watching && <CircleDot className="size-3.5 text-info" aria-label="watching" />}
                  <a
                    href={pr.url}
                    target="_blank"
                    rel="noreferrer"
                    className="text-muted-foreground hover:text-foreground"
                  >
                    <ExternalLink className="size-3.5" />
                  </a>
                </div>
              </div>
            )
          })}
        </div>
      )}
    </Page>
  )
}
