/** a thread's header: its title (click to rename), agent, branch and status; the panels and git actions. */
import type { HostView } from "@arco/client"
import type { SessionInfo } from "@arco/core/types"
import {
  Check,
  Eye,
  EyeOff,
  FileDiff,
  GitBranch,
  GitMerge,
  GitPullRequest,
  Info,
  MoreHorizontal,
  PanelLeft,
  Pencil,
  Search,
  Square,
  SquareTerminal,
  Trash2,
  Undo2,
} from "lucide-react"
import { changedOf, prsOf, statusText, titleOf } from "../../lib/session.ts"
import { useObservable } from "../../state.ts"
import { Button } from "../../ui/button.tsx"
import { cn } from "../../ui/cn.ts"
import { confirm } from "../../ui/dialog.tsx"
import { Menu, MenuItem, MenuSeparator } from "../../ui/menu.tsx"
import { MOD } from "../../ui/misc.tsx"
import { toast, toastError } from "../../ui/toast.tsx"
import { Tip } from "../../ui/tooltip.tsx"
import { ConnDot } from "../sidebar/Sidebar.tsx"
import { DiffStatLabel, StatusIcon } from "../StatusIcon.tsx"
import { threadActions } from "./actions.ts"
import { AGENT_LABEL } from "./TargetPicker.tsx"

export type Panel = "diff" | "details" | "terminal" | null

export function ThreadHeader({
  host,
  s,
  panel,
  setPanel,
  onMenu,
  zen,
  setZen,
  onFind,
}: {
  host: HostView
  s: SessionInfo
  panel: Panel
  setPanel: (p: Panel) => void
  onMenu?: () => void
  /** set on a chat: whether its work is hidden. */
  zen?: boolean
  setZen?: (v: boolean) => void
  onFind?: () => void
}) {
  const conn = useObservable(host.conn.state)
  const changed = changedOf(s)
  const pr = prsOf(s)[0]
  const act = threadActions(host, s)
  const operate = host.host.scopes.includes("operate")

  const merge = async () => {
    const ok = await confirm({
      title: `Merge ${s.branch ?? "this branch"}?`,
      body: `Its commits go into ${s.baseRef ?? "the branch it started from"}, and the thread is marked done.`,
      confirm: "Merge",
    })
    if (!ok) return
    host.conn
      .request("session.merge", { id: s.id })
      .then((r: any) =>
        toast(r?.status === "merged" ? `Merged into ${r.target}` : String(r?.message ?? r?.status ?? "Done")),
      )
      .catch(toastError)
  }
  const openPr = () =>
    host.conn
      .request("session.pr", { id: s.id })
      .then((r: any) => {
        toast(r?.url ? "Pull request opened" : "Pull request requested", {
          action: r?.url ? { label: "View", run: () => window.open(r.url, "_blank", "noopener") } : undefined,
        })
      })
      .catch(toastError)

  return (
    <header className="safe-top shrink-0 border-b bg-background/95 backdrop-blur">
      <div className="flex h-12 items-center gap-2 px-3">
        {onMenu && (
          <Button variant="ghost" size="icon-sm" onClick={onMenu} className="md:hidden">
            <PanelLeft />
          </Button>
        )}
        <StatusIcon s={s} />
        <div className="min-w-0 flex-1">
          <button
            type="button"
            onClick={act.rename}
            disabled={!operate}
            className="group flex max-w-full items-center gap-1.5 text-left"
          >
            <span className="truncate text-sm font-medium">{titleOf(s)}</span>
            {operate && <Pencil className="hidden size-3 shrink-0 text-muted-foreground group-hover:block" />}
          </button>
          <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
            <span className="shrink-0">{statusText(s)}</span>
            <span className="shrink-0">· {AGENT_LABEL[s.agent] ?? s.agent}</span>
            {s.branch && (
              <span className="flex min-w-0 items-center gap-1">
                · <GitBranch className="size-3 shrink-0" />
                <span className="truncate">{s.branch}</span>
              </span>
            )}
            <span className="hidden min-w-0 shrink items-center gap-1 whitespace-nowrap lg:flex">
              · <ConnDot state={conn} /> <span className="truncate">{host.host.label}</span>
            </span>
          </div>
        </div>
        {pr && (
          <Tip
            content={`PR #${pr.number}: ${pr.state.toLowerCase()}${pr.checks.failed ? `, ${pr.checks.failed} checks failed` : pr.checks.pending ? ", checks running" : ""}`}
          >
            <a
              href={pr.url}
              target="_blank"
              rel="noreferrer noopener"
              className="hidden h-7 items-center gap-1 rounded-md border px-2 text-xs hover:bg-accent sm:inline-flex"
            >
              <GitPullRequest
                className={cn(
                  "size-3.5",
                  pr.state === "MERGED" ? "text-violet-500" : pr.checks.failed ? "text-destructive" : "text-success",
                )}
              />
              #{pr.number}
            </a>
          </Tip>
        )}
        <Tip content="Changes">
          <Button
            variant={panel === "diff" ? "default" : "ghost"}
            size="sm"
            onClick={() => setPanel(panel === "diff" ? null : "diff")}
          >
            <FileDiff />
            {changed ? (
              <DiffStatLabel plus={changed.plus} minus={changed.minus} />
            ) : (
              <span className="hidden sm:inline">Diff</span>
            )}
          </Button>
        </Tip>
        <Tip content="Details: pull request, branch, sub-agents, activity">
          <Button
            variant={panel === "details" ? "default" : "ghost"}
            size="icon-sm"
            onClick={() => setPanel(panel === "details" ? null : "details")}
          >
            <Info />
          </Button>
        </Tip>
        <Tip content="Terminal">
          <Button
            variant={panel === "terminal" ? "default" : "ghost"}
            size="icon-sm"
            onClick={() => setPanel(panel === "terminal" ? null : "terminal")}
          >
            <SquareTerminal />
          </Button>
        </Tip>
        <Menu
          align="end"
          trigger={
            <Button variant="ghost" size="icon-sm">
              <MoreHorizontal />
            </Button>
          }
        >
          {onFind && (
            <MenuItem icon={<Search />} onClick={onFind} hint={`${MOD}F`}>
              Find in thread
            </MenuItem>
          )}
          {zen !== undefined && setZen && (
            <MenuItem icon={zen ? <Eye /> : <EyeOff />} onClick={() => setZen(!zen)}>
              {zen ? "Show the agent's work" : "Hide the agent's work"}
            </MenuItem>
          )}
          {(onFind || zen !== undefined) && operate && <MenuSeparator />}
          {operate && s.branch && (
            <MenuItem icon={<GitMerge />} onClick={merge}>
              Merge into {s.baseRef ?? "base"}
            </MenuItem>
          )}
          {operate && s.branch && !pr && (
            <MenuItem icon={<GitPullRequest />} onClick={openPr}>
              Open pull request
            </MenuItem>
          )}
          {operate && s.branch && <MenuSeparator />}
          {operate && (
            <>
              <MenuItem icon={<Pencil />} onClick={act.rename}>
                Rename
              </MenuItem>
              <MenuItem icon={s.done ? <Undo2 /> : <Check />} onClick={act.toggleDone}>
                {s.done ? "Mark not done" : "Mark done"}
              </MenuItem>
              {act.canStop && (
                <MenuItem icon={<Square />} onClick={act.stop}>
                  Stop
                </MenuItem>
              )}
              <MenuSeparator />
              <MenuItem icon={<Trash2 />} danger onClick={() => act.remove(Boolean(s.branch))}>
                Remove thread
              </MenuItem>
            </>
          )}
        </Menu>
      </div>
    </header>
  )
}
