/** one thread in the sidebar: status, title, what it changed, its PR, when it last moved; actions on hover. */
import type { HostView } from "@arco/client"
import type { SessionInfo } from "@arco/core/types"
import { Archive, BellOff, Check, GitPullRequest, MoreHorizontal, Pencil, Square, Trash2, Undo2 } from "lucide-react"
import { type Picked, selection, useSelection } from "../../lib/selection.ts"
import { changedOf, prsOf, titleOf } from "../../lib/session.ts"
import { navigate, threadPath } from "../../router.ts"
import { cn } from "../../ui/cn.ts"
import { Menu, MenuItem, MenuSeparator } from "../../ui/menu.tsx"
import { RelativeTime } from "../../ui/misc.tsx"
import { DiffStatLabel, StatusIcon } from "../StatusIcon.tsx"
import { threadActions } from "../thread/actions.ts"

export function ThreadRow({
  host,
  s,
  active,
  shown,
}: {
  host: HostView
  s: SessionInfo
  active: boolean
  /** the threads as the sidebar shows them, for a shift+click range. */
  shown: Picked[]
}) {
  const picked = useSelection()
  const isPicked = picked.has(`${host.host.hostId}\u0000${s.id}`)
  const changed = changedOf(s)
  const pr = prsOf(s)[0]
  const act = threadActions(host, s)
  return (
    <div
      className={cn(
        "group relative flex h-8 items-center gap-2 rounded-md pl-2 pr-1 text-[13px] transition-colors",
        isPicked
          ? "bg-primary/12 text-foreground ring-1 ring-primary/30 ring-inset"
          : active
            ? "bg-accent text-foreground"
            : "text-foreground/85 hover:bg-accent/60",
      )}
    >
      <button
        type="button"
        onClick={(e) => {
          if (e.metaKey || e.ctrlKey) return selection.toggle(host, s)
          if (e.shiftKey) return selection.range(host, s, shown)
          selection.clear()
          navigate(threadPath(host.host.hostId, s.id))
        }}
        className="absolute inset-0 rounded-md"
        aria-label={titleOf(s)}
      />
      <StatusIcon s={s} />
      <span className={cn("pointer-events-none min-w-0 flex-1 truncate", s.done && "text-muted-foreground")}>
        {titleOf(s)}
      </span>
      <span className="pointer-events-none flex shrink-0 items-center gap-1.5 group-hover:hidden">
        {pr && (
          <GitPullRequest
            className={cn(
              "size-3.5",
              pr.state === "MERGED"
                ? "text-violet-500"
                : pr.state === "CLOSED"
                  ? "text-destructive"
                  : pr.checks.failed
                    ? "text-destructive"
                    : "text-success",
            )}
          />
        )}
        {changed && <DiffStatLabel plus={changed.plus} minus={changed.minus} />}
        <RelativeTime
          at={s.lastActivityAt ?? s.updatedAt}
          className="w-7 text-right text-[11px] text-muted-foreground"
        />
      </span>
      <span className="relative hidden shrink-0 group-hover:flex has-[[data-popup-open]]:flex">
        <Menu
          align="end"
          trigger={
            <button
              type="button"
              className="flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <MoreHorizontal className="size-4" />
            </button>
          }
        >
          <MenuItem icon={<Pencil />} onClick={act.rename}>
            Rename
          </MenuItem>
          <MenuItem icon={s.done ? <Undo2 /> : <Check />} onClick={act.toggleDone}>
            {s.done ? "Mark not done" : "Mark done"}
          </MenuItem>
          <MenuItem icon={<BellOff />} onClick={act.snooze}>
            Snooze 1 hour
          </MenuItem>
          {act.canStop && (
            <MenuItem icon={<Square />} onClick={act.stop}>
              Stop
            </MenuItem>
          )}
          <MenuSeparator />
          <MenuItem icon={<Archive />} onClick={() => act.remove(false)}>
            Remove, keep worktree
          </MenuItem>
          <MenuItem icon={<Trash2 />} danger onClick={() => act.remove(true)}>
            Remove with worktree
          </MenuItem>
        </Menu>
      </span>
    </div>
  )
}
