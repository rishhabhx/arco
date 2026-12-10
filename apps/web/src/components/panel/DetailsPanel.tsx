/**
 * a thread's details: its pull request (status, checks, and what can be done to it), its branch (merge, sync, PR,
 * review), its sub-agents, and what happened to it. each section asks the host itself and says when it can't.
 */
import type { HostView } from "@arco/client"
import type { SessionInfo } from "@arco/core/types"
import {
  Bot,
  CheckCircle2,
  CircleDashed,
  ExternalLink,
  Eye,
  EyeOff,
  GitBranch,
  GitMerge,
  GitPullRequest,
  History,
  RefreshCw,
  RotateCcw,
  ScanSearch,
  XCircle,
} from "lucide-react"
import { type ReactNode, useCallback, useEffect, useState } from "react"
import { prsOf } from "../../lib/session.ts"
import { navigate, threadPath } from "../../router.ts"
import { Button } from "../../ui/button.tsx"
import { cn } from "../../ui/cn.ts"
import { confirm } from "../../ui/dialog.tsx"
import { Menu, MenuItem } from "../../ui/menu.tsx"
import { RelativeTime, Spinner } from "../../ui/misc.tsx"
import { toast, toastError } from "../../ui/toast.tsx"

interface Check {
  name: string
  state: "pending" | "passed" | "failed"
  url: string | null
}
interface PrStatus {
  number: number
  url: string
  title: string
  state: string
  draft: boolean
  mergeable: string
  mergeState: string | null
  branch: string
  base: string
  review: string | null
  autoMerge: boolean
  checks: Check[]
}

function Section({
  title,
  icon,
  right,
  children,
}: {
  title: string
  icon: ReactNode
  right?: ReactNode
  children: ReactNode
}) {
  return (
    <section className="border-b px-4 py-4">
      <div className="mb-3 flex items-center gap-2 text-[13px] font-medium [&_svg]:size-4 [&_svg]:text-muted-foreground">
        {icon}
        <span className="flex-1">{title}</span>
        {right}
      </div>
      {children}
    </section>
  )
}

function PrSection({ host, s }: { host: HostView; s: SessionInfo }) {
  const [st, setSt] = useState<PrStatus | null>(null)
  const [error, setError] = useState<{ reason: string; message: string } | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const watched = prsOf(s)[0]
  const operate = host.host.scopes.includes("operate")
  const load = useCallback(() => {
    setError(null)
    host.conn
      .request("pr.status", { id: s.id })
      .then((r) => setSt(r as PrStatus))
      .catch((e: any) => {
        setSt(null)
        setError({ reason: e.reason ?? "", message: e.message })
      })
  }, [host, s.id])
  // biome-ignore lint/correctness/useExhaustiveDependencies: asked again as the thread or its PR moves
  useEffect(load, [load, watched?.state, watched?.checks.failed, watched?.checks.pending])

  const run = async (what: string, fn: () => Promise<unknown>, done: string) => {
    setBusy(what)
    try {
      await fn()
      toast(done)
      load()
    } catch (e) {
      toastError(e)
    } finally {
      setBusy(null)
    }
  }

  if (!st) {
    const plain: Record<string, string> = {
      no_pr: "No pull request yet.",
      no_branch: "This thread works without a branch of its own.",
      no_github_remote: "No GitHub remote: this repository isn't on GitHub.",
      gh_missing: "GitHub's gh isn't installed on the host.",
      gh_signed_out: "gh isn't signed in on the host (gh auth login).",
    }
    if (error && plain[error.reason]) return <p className="text-sm text-muted-foreground">{plain[error.reason]}</p>
    if (error) return <p className="text-sm text-muted-foreground">{error.message}</p>
    return <Spinner />
  }
  const failed = st.checks.filter((c) => c.state === "failed").length
  const pending = st.checks.filter((c) => c.state === "pending").length
  return (
    <div className="flex flex-col gap-3">
      <a href={st.url} target="_blank" rel="noreferrer noopener" className="group flex items-start gap-2">
        <GitPullRequest
          className={cn(
            "mt-0.5 size-4 shrink-0",
            st.state === "MERGED"
              ? "text-violet-500"
              : st.state === "CLOSED"
                ? "text-destructive"
                : st.draft
                  ? "text-muted-foreground"
                  : "text-success",
          )}
        />
        <span className="min-w-0 text-sm">
          <span className="font-medium group-hover:underline">{st.title}</span>{" "}
          <span className="text-muted-foreground">#{st.number}</span>
          <span className="block text-xs text-muted-foreground">
            {st.draft ? "Draft · " : ""}
            {st.state.toLowerCase()} · {st.branch} → {st.base}
            {st.review ? ` · ${st.review.toLowerCase().replace(/_/g, " ")}` : ""}
            {st.mergeable === "CONFLICTING" ? " · conflicts" : ""}
            {st.autoMerge ? " · auto-merge on" : ""}
          </span>
        </span>
        <ExternalLink className="ml-auto size-3.5 shrink-0 text-muted-foreground" />
      </a>
      {st.checks.length > 0 && (
        <div className="rounded-lg border">
          <div className="border-b px-3 py-1.5 text-xs text-muted-foreground">
            {failed ? `${failed} failed` : pending ? `${pending} running` : "All checks passed"} · {st.checks.length}{" "}
            checks
          </div>
          <div className="max-h-48 overflow-y-auto py-1">
            {st.checks.map((c) => (
              <a
                key={c.name}
                href={c.url ?? undefined}
                target="_blank"
                rel="noreferrer noopener"
                className="flex h-7 items-center gap-2 px-3 text-[13px] hover:bg-accent/60"
              >
                {c.state === "passed" ? (
                  <CheckCircle2 className="size-3.5 text-success" />
                ) : c.state === "failed" ? (
                  <XCircle className="size-3.5 text-destructive" />
                ) : (
                  <CircleDashed className="size-3.5 animate-spin text-warning [animation-duration:3s]" />
                )}
                <span className="truncate">{c.name}</span>
              </a>
            ))}
          </div>
        </div>
      )}
      {operate && st.state === "OPEN" && (
        <div className="flex flex-wrap gap-2">
          {failed > 0 && (
            <Button
              variant="outline"
              disabled={busy != null}
              onClick={() =>
                run("rerun", () => host.conn.request("pr.rerun", { id: s.id }), "Failed checks running again")
              }
            >
              <RotateCcw /> Re-run failed
            </Button>
          )}
          <Menu
            trigger={
              <Button variant="outline" disabled={busy != null}>
                <RefreshCw /> Update branch
              </Button>
            }
          >
            <MenuItem
              onClick={() =>
                run("update", () => host.conn.request("pr.update", { id: s.id }), "Base merged into the branch")
              }
            >
              Merge base in
            </MenuItem>
            <MenuItem
              onClick={() =>
                run(
                  "update",
                  () => host.conn.request("pr.update", { id: s.id, rebase: true }),
                  "Branch rebased on base",
                )
              }
            >
              Rebase on base
            </MenuItem>
          </Menu>
          <Menu
            trigger={
              <Button variant="primary" disabled={busy != null || st.mergeable === "CONFLICTING"}>
                <GitMerge /> Merge
              </Button>
            }
          >
            {(["squash", "merge", "rebase"] as const).map((m) => (
              <MenuItem
                key={m}
                onClick={async () => {
                  if (
                    await confirm({
                      title: `${m[0]!.toUpperCase()}${m.slice(1)} #${st.number}?`,
                      body: `${st.branch} goes into ${st.base} on GitHub.`,
                      confirm: "Merge",
                    })
                  )
                    run("merge", () => host.conn.request("pr.merge", { id: s.id, method: m }), `#${st.number} merged`)
                }}
              >
                {m === "squash" ? "Squash and merge" : m === "merge" ? "Create a merge commit" : "Rebase and merge"}
              </MenuItem>
            ))}
            <MenuItem
              onClick={() =>
                run(
                  "merge",
                  () => host.conn.request("pr.merge", { id: s.id, auto: true }),
                  "Auto-merge on: it merges when checks pass",
                )
              }
            >
              Merge when checks pass
            </MenuItem>
          </Menu>
          {busy && <Spinner className="self-center" />}
        </div>
      )}
      {operate && (
        <button
          type="button"
          onClick={() =>
            host.conn
              .request("session.watchPr", { id: s.id, on: !watched?.watching })
              .then(() =>
                toast(
                  watched?.watching
                    ? "Stopped watching"
                    : "Watching: the agent hears of failed checks and review comments",
                ),
              )
              .catch(toastError)
          }
          className="flex items-center gap-2 text-left text-xs text-muted-foreground hover:text-foreground"
        >
          {watched?.watching ? <Eye className="size-3.5" /> : <EyeOff className="size-3.5" />}
          {watched?.watching
            ? "Watching: the agent is told of failed checks and reviews"
            : "Not watched: turn on to tell the agent of failed checks and reviews"}
        </button>
      )}
    </div>
  )
}

function BranchSection({ host, s }: { host: HostView; s: SessionInfo }) {
  const [busy, setBusy] = useState(false)
  const run = async (fn: () => Promise<any>, done: (r: any) => string) => {
    setBusy(true)
    try {
      toast(done(await fn()))
    } catch (e) {
      toastError(e)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="flex flex-col gap-3">
      <p className="text-sm">
        <span className="font-mono text-[13px]">{s.branch}</span>
        <span className="text-muted-foreground"> from {s.baseRef ?? "its base"}</span>
      </p>
      <div className="flex flex-wrap gap-2">
        <Button
          variant="outline"
          disabled={busy}
          onClick={async () => {
            if (
              await confirm({
                title: `Merge ${s.branch} into ${s.baseRef ?? "base"}?`,
                body: "Locally, with git. The thread is marked done.",
                confirm: "Merge",
              })
            )
              run(
                () => host.conn.request("session.merge", { id: s.id }),
                (r) => (r?.status === "merged" ? `Merged into ${r.target}` : String(r?.message ?? r?.status)),
              )
          }}
        >
          <GitMerge /> Merge locally
        </Button>
        <Button
          variant="outline"
          disabled={busy}
          onClick={() =>
            run(
              () => host.conn.request("session.sync", { id: s.id }),
              (r) => String(r?.message ?? (r?.status ? `Sync: ${r.status}` : "Synced")),
            )
          }
        >
          <RefreshCw /> Sync from base
        </Button>
        {prsOf(s).length === 0 && (
          <Button
            variant="outline"
            disabled={busy}
            onClick={() =>
              run(
                () => host.conn.request("session.pr", { id: s.id }),
                (r) => (r?.url ? `Pull request: ${r.url}` : "Pull request requested"),
              )
            }
          >
            <GitPullRequest /> Open pull request
          </Button>
        )}
        <Button
          variant="outline"
          disabled={busy}
          onClick={() =>
            run(
              () => host.conn.request("session.review", { id: s.id, agent: "auto" }),
              () => "Review started in a new thread",
            )
          }
        >
          <ScanSearch /> Review
        </Button>
      </div>
    </div>
  )
}

interface Child {
  id: string
  title: string
  agent: string
  role: string
  state: string
  needs: string | null
}

function SubagentsSection({ host, s }: { host: HostView; s: SessionInfo }) {
  const [list, setList] = useState<Child[] | null>(null)
  // biome-ignore lint/correctness/useExhaustiveDependencies: asked again as the thread moves
  useEffect(() => {
    host.conn
      .request("subagent.list", { parentId: s.id })
      .then((r) => setList(r as Child[]))
      .catch(() => setList([]))
  }, [host, s.id, s.lastActivityAt])
  if (!list?.length) return null
  return (
    <Section title={`Sub-agents · ${list.length}`} icon={<Bot />}>
      <div className="flex flex-col">
        {list.map((c) => (
          <button
            key={c.id}
            type="button"
            onClick={() => navigate(threadPath(host.host.hostId, c.id))}
            className="flex h-8 items-center gap-2 rounded-md px-2 text-left text-[13px] hover:bg-accent/60"
          >
            <span
              className={cn(
                "size-2 rounded-full",
                c.state === "running"
                  ? "bg-info"
                  : c.state === "needs_input"
                    ? "bg-warning"
                    : c.state === "failed"
                      ? "bg-destructive"
                      : "bg-success",
              )}
            />
            <span className="min-w-0 flex-1 truncate">{c.title}</span>
            <span className="text-xs text-muted-foreground">
              {c.role} · {c.agent}
            </span>
          </button>
        ))}
      </div>
    </Section>
  )
}

interface Ev {
  id: number
  ts: number
  type: string
  data: any
}

const EVENT_TEXT: Record<string, (d: any) => string> = {
  created: () => "Started",
  status: (d) => `Status: ${d?.to ?? d?.status ?? ""}`,
  merge: (d) => `Merge: ${d?.status ?? ""}${d?.target ? ` into ${d.target}` : ""}`,
  pr: (d) => (d?.url ? `Pull request ${d.url}` : "Pull request"),
  review: (d) => `Review${d?.verdict ? `: ${d.verdict}` : ""}`,
  done: () => "Marked done",
  rewind: (d) => `Rewound to turn ${d?.to ?? ""}`,
  switched: (d) => `Moved to ${d?.to ?? d?.accountId ?? "another account"}`,
  continued: () => "Continued",
  limit: () => "Hit a usage limit",
  notified: () => "You were notified",
  unsnoozed: () => "Woke from snooze",
  detached: () => "Detached",
}

function EventsSection({ host, s }: { host: HostView; s: SessionInfo }) {
  const [list, setList] = useState<Ev[]>([])
  // biome-ignore lint/correctness/useExhaustiveDependencies: asked again as the thread moves
  useEffect(() => {
    host.conn
      .request("session.events", { id: s.id, limit: 40 })
      .then((r) => setList((r as Ev[]).reverse()))
      .catch(() => setList([]))
  }, [host, s.id, s.updatedAt])
  if (!list.length) return null
  return (
    <Section title="Activity" icon={<History />}>
      <ol className="flex flex-col gap-1.5">
        {list.slice(0, 25).map((e) => (
          <li key={e.id} className="flex gap-2 text-xs">
            <RelativeTime at={e.ts} className="w-8 shrink-0 text-muted-foreground" />
            <span className="min-w-0 truncate">{EVENT_TEXT[e.type]?.(e.data) ?? e.type}</span>
          </li>
        ))}
      </ol>
    </Section>
  )
}

export function DetailsPanel({ host, s }: { host: HostView; s: SessionInfo }) {
  const operate = host.host.scopes.includes("operate")
  return (
    <div className="h-full overflow-y-auto">
      {s.branch && (
        <Section title="Pull request" icon={<GitPullRequest />}>
          <PrSection host={host} s={s} />
        </Section>
      )}
      {s.branch && operate && (
        <Section title="Branch" icon={<GitBranch />}>
          <BranchSection host={host} s={s} />
        </Section>
      )}
      <SubagentsSection host={host} s={s} />
      <EventsSection host={host} s={s} />
      <section className="px-4 py-4 text-xs text-muted-foreground">
        <p className="font-mono break-all">{s.worktreePath}</p>
        <p className="mt-1">
          {s.id} · {s.agent}
          {typeof s.meta.model === "string" ? ` · ${s.meta.model}` : ""} · started <RelativeTime at={s.createdAt} />
        </p>
      </section>
    </div>
  )
}
