/**
 * a project's GitHub issues: open or closed, searched, each read in full; starting work on one opens a new thread
 * with the issue in its composer, to send as it is or change first.
 */
import type { HostView } from "@arco/client"
import {
  ChevronDown,
  CircleDot,
  CircleCheck,
  ExternalLink,
  FolderGit2,
  MessageSquare,
  Play,
  Search,
} from "lucide-react"
import { useEffect, useState } from "react"
import { Markdown } from "../components/thread/Markdown.tsx"
import { writeLocal } from "../lib/local.ts"
import { navigate, newPath } from "../router.ts"
import { useLive, useWorkspace } from "../state.ts"
import { Button } from "../ui/button.tsx"
import { cn } from "../ui/cn.ts"
import { Dialog } from "../ui/dialog.tsx"
import { Menu, MenuItem } from "../ui/menu.tsx"
import { Empty, RelativeTime, Spinner } from "../ui/misc.tsx"
import { toastError } from "../ui/toast.tsx"
import { Page } from "./Page.tsx"

type Row = {
  number: number
  title: string
  state: "open" | "closed"
  labels: string[]
  author: string | null
  comments: number
  updatedAt: number
  url: string
}
type Full = Row & { body: string; thread: { author: string | null; body: string; at: number }[]; prompt: string }

function IssueDialog({
  host,
  cwd,
  n,
  onClose,
}: {
  host: HostView
  cwd: string
  n: number | null
  onClose: () => void
}) {
  const [issue, setIssue] = useState<Full | null>(null)
  useEffect(() => {
    setIssue(null)
    if (n == null) return
    host.conn
      .request("issue.get", { cwd, number: n })
      .then((r) => setIssue(r as Full))
      .catch((e) => {
        toastError(e)
        onClose()
      })
  }, [host, cwd, n, onClose])
  const start = () => {
    if (!issue) return
    writeLocal(`draft.new.${host.host.hostId}`, issue.prompt)
    onClose()
    navigate(newPath(host.host.hostId, cwd))
  }
  return (
    <Dialog
      open={n != null}
      onOpenChange={(o) => !o && onClose()}
      title={issue ? `#${issue.number} ${issue.title}` : `#${n ?? ""}`}
      className="w-[min(44rem,calc(100vw-2rem))]"
    >
      {!issue ? (
        <div className="flex justify-center p-6">
          <Spinner />
        </div>
      ) : (
        <div className="flex max-h-[65vh] flex-col gap-3">
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span>{issue.author ?? "someone"}</span>
            <span>
              updated <RelativeTime at={issue.updatedAt} />
            </span>
            {issue.labels.map((l) => (
              <span key={l} className="rounded-full border px-2 py-0.5">
                {l}
              </span>
            ))}
            <a
              href={issue.url}
              target="_blank"
              rel="noreferrer"
              className="ml-auto inline-flex items-center gap-1 hover:text-foreground"
            >
              GitHub <ExternalLink className="size-3" />
            </a>
          </div>
          <div className="min-h-0 overflow-y-auto rounded-lg border p-3">
            {issue.body.trim() ? (
              <Markdown text={issue.body} />
            ) : (
              <p className="text-sm text-muted-foreground">No description.</p>
            )}
            {issue.thread.map((c, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: comments come in order and don't move
              <div key={i} className="mt-3 border-t pt-3">
                <p className="mb-1 text-xs text-muted-foreground">
                  {c.author ?? "someone"} · <RelativeTime at={c.at} />
                </p>
                <Markdown text={c.body} />
              </div>
            ))}
          </div>
          {host.host.scopes.includes("operate") && (
            <div className="flex justify-end">
              <Button variant="primary" onClick={start}>
                <Play /> Start a thread on it
              </Button>
            </div>
          )}
        </div>
      )}
    </Dialog>
  )
}

export function Issues({ onMenu }: { onMenu?: () => void }) {
  const { groups } = useWorkspace()
  const projects = groups.filter((g) => g.project)
  const [at, setAt] = useState(0)
  const g = projects[Math.min(at, projects.length - 1)]
  const live = useLive(g?.host)
  const [state, setState] = useState<"open" | "closed">("open")
  const [query, setQuery] = useState("")
  const [search, setSearch] = useState("")
  const [rows, setRows] = useState<Row[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [opened, setOpened] = useState<number | null>(null)
  useEffect(() => {
    const t = setTimeout(() => setSearch(query), 300)
    return () => clearTimeout(t)
  }, [query])
  useEffect(() => {
    if (!g || !live) return
    let gone = false
    setRows(null)
    setError(null)
    g.host.conn
      .request("issues.list", { cwd: g.path, state, search: search || undefined })
      .then((r) => !gone && setRows(r as Row[]))
      .catch((e: Error) => !gone && setError(e.message))
    return () => {
      gone = true
    }
  }, [g, live, state, search])

  return (
    <Page
      title="Issues"
      onMenu={onMenu}
      right={
        g && (
          <Menu
            align="end"
            trigger={
              <Button variant="outline" size="sm">
                <FolderGit2 /> {g.name} <ChevronDown />
              </Button>
            }
          >
            {projects.map((p, i) => (
              <MenuItem key={`${p.host.host.hostId}:${p.path}`} onClick={() => setAt(i)}>
                {p.name}
                {projects.some((q) => q.host !== p.host) && (
                  <span className="ml-2 text-xs text-muted-foreground">{p.host.host.label}</span>
                )}
              </MenuItem>
            ))}
          </Menu>
        )
      }
    >
      {!g ? (
        <Empty icon={<FolderGit2 />} title="No projects">
          Add a project to see its issues.
        </Empty>
      ) : (
        <>
          <div className="mb-3 flex items-center gap-2">
            <div className="flex rounded-lg border p-0.5">
              {(["open", "closed"] as const).map((s) => (
                <button
                  key={s}
                  type="button"
                  onClick={() => setState(s)}
                  className={cn(
                    "h-7 rounded-md px-3 text-[13px] capitalize",
                    state === s ? "bg-accent" : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {s}
                </button>
              ))}
            </div>
            <label className="flex h-8 flex-1 items-center gap-2 rounded-lg border px-2.5 focus-within:border-ring">
              <Search className="size-3.5 text-muted-foreground" />
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search issues"
                className="min-w-0 flex-1 bg-transparent text-[13px] outline-none"
              />
            </label>
          </div>
          {error ? (
            <p className="rounded-xl border bg-card px-4 py-3 text-sm text-muted-foreground">{error}</p>
          ) : !rows ? (
            <div className="flex justify-center p-6">
              <Spinner />
            </div>
          ) : rows.length === 0 ? (
            <Empty icon={<CircleDot />} title={search ? "No issues match" : `No ${state} issues`} />
          ) : (
            <div className="divide-y rounded-xl border bg-card">
              {rows.map((r) => (
                <button
                  key={r.number}
                  type="button"
                  onClick={() => setOpened(r.number)}
                  className="flex w-full items-start gap-3 px-4 py-3 text-left hover:bg-accent/40"
                >
                  {r.state === "open" ? (
                    <CircleDot className="mt-0.5 size-4 shrink-0 text-success" />
                  ) : (
                    <CircleCheck className="mt-0.5 size-4 shrink-0 text-[oklch(0.6_0.2_300)]" />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="text-sm">
                      {r.title} <span className="text-muted-foreground">#{r.number}</span>
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                      {r.labels.map((l) => (
                        <span key={l} className="rounded-full border px-1.5">
                          {l}
                        </span>
                      ))}
                      <span>
                        {r.author ?? "someone"} · <RelativeTime at={r.updatedAt} />
                      </span>
                    </div>
                  </div>
                  {r.comments > 0 && (
                    <span className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
                      <MessageSquare className="size-3.5" /> {r.comments}
                    </span>
                  )}
                </button>
              ))}
            </div>
          )}
          <IssueDialog host={g.host} cwd={g.path} n={opened} onClose={closeDialog(setOpened)} />
        </>
      )}
    </Page>
  )
}

const closers = new WeakMap<object, () => void>()
/** one close function per setter, so the dialog's effect doesn't run again on every render. */
function closeDialog(set: (n: number | null) => void) {
  let f = closers.get(set)
  if (!f) {
    f = () => set(null)
    closers.set(set, f)
  }
  return f
}
