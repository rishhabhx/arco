/** what can be done to every selected thread at once: done, snooze, stop, remove. esc lets them go. */
import { LIVE_STATUSES } from "@arco/core/types"
import { BellOff, Check, Square, Trash2, X } from "lucide-react"
import { useEffect } from "react"
import { selection, useSelection, type Picked } from "../../lib/selection.ts"
import { navigate } from "../../router.ts"
import { Button } from "../../ui/button.tsx"
import { confirm } from "../../ui/dialog.tsx"
import { toast } from "../../ui/toast.tsx"
import { Tip } from "../../ui/tooltip.tsx"

/** one request per thread; says how many went and the first failure, if any. */
async function each(list: Picked[], run: (p: Picked) => Promise<unknown>, did: string) {
  const results = await Promise.allSettled(list.map(run))
  const failed = results.filter((r): r is PromiseRejectedResult => r.status === "rejected")
  if (failed.length)
    toast(`${did} ${list.length - failed.length} of ${list.length}: ${(failed[0]!.reason as Error).message}`, {
      tone: "error",
    })
  else toast(`${did} ${list.length} ${list.length === 1 ? "thread" : "threads"}`)
}

export function SelectionBar() {
  const picked = useSelection()
  const list = [...picked.values()]
  useEffect(() => {
    if (!list.length) return
    const key = (e: KeyboardEvent) => e.key === "Escape" && selection.clear()
    window.addEventListener("keydown", key)
    return () => window.removeEventListener("keydown", key)
  }, [list.length])
  if (!list.length) return null
  const live = list.filter((p) => LIVE_STATUSES.includes(p.s.status))
  const allDone = list.every((p) => p.s.done)
  return (
    <div className="flex items-center gap-0.5 border-t bg-card px-2 py-1.5">
      <span className="flex-1 pl-1 text-xs font-medium">{list.length} selected</span>
      <Tip content={allDone ? "Mark not done" : "Mark done"}>
        <Button
          variant="ghost"
          size="icon-sm"
          onClick={() =>
            each(
              list,
              (p) => p.host.conn.request("session.done", { id: p.s.id, done: !allDone }),
              allDone ? "Reopened" : "Marked done",
            ).then(selection.clear)
          }
        >
          <Check />
        </Button>
      </Tip>
      <Tip content="Snooze 1 hour">
        <Button
          variant="ghost"
          size="icon-sm"
          onClick={() =>
            each(
              list,
              (p) => p.host.conn.request("session.snooze", { id: p.s.id, until: Date.now() + 3600_000 }),
              "Snoozed",
            ).then(selection.clear)
          }
        >
          <BellOff />
        </Button>
      </Tip>
      {live.length > 0 && (
        <Tip content={`Stop ${live.length} running`}>
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={() => each(live, (p) => p.host.conn.request("session.stop", { id: p.s.id }), "Stopped")}
          >
            <Square />
          </Button>
        </Tip>
      )}
      <Tip content="Remove (worktrees stay)">
        <Button
          variant="ghost"
          size="icon-sm"
          onClick={async () => {
            const ok = await confirm({
              title: `Remove ${list.length} ${list.length === 1 ? "thread" : "threads"}?`,
              body: "Their worktrees and branches stay on disk.",
              confirm: "Remove",
              danger: true,
            })
            if (!ok) return
            await each(
              list,
              (p) => p.host.conn.request("session.remove", { id: p.s.id, worktree: false, safe: true }),
              "Removed",
            )
            if (list.some((p) => location.pathname.includes(encodeURIComponent(p.s.id)))) navigate("/", true)
            selection.clear()
          }}
        >
          <Trash2 />
        </Button>
      </Tip>
      <Tip content="Clear (Esc)">
        <Button variant="ghost" size="icon-sm" onClick={selection.clear}>
          <X />
        </Button>
      </Tip>
    </div>
  )
}
