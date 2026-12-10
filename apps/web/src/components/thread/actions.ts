/** what can be done to a thread from anywhere (sidebar, header, palette): each reports its own failure. */
import type { HostView } from "@arco/client"
import type { SessionInfo } from "@arco/core/types"
import { LIVE_STATUSES } from "@arco/core/types"
import { titleOf } from "../../lib/session.ts"
import { navigate } from "../../router.ts"
import { confirm } from "../../ui/dialog.tsx"
import { toast, toastError } from "../../ui/toast.tsx"
import { askText } from "../../ui/prompt.tsx"

export function threadActions(host: HostView, s: SessionInfo) {
  const c = host.conn
  return {
    canStop: LIVE_STATUSES.includes(s.status),
    rename: async () => {
      const title = await askText({ title: "Rename thread", value: titleOf(s), confirm: "Rename" })
      if (title?.trim()) c.request("session.update", { id: s.id, title: title.trim() }).catch(toastError)
    },
    toggleDone: () =>
      c
        .request("session.done", { id: s.id, done: !s.done })
        .then(() =>
          toast(s.done ? "Marked not done" : "Marked done", {
            action: {
              label: "Undo",
              run: () => void c.request("session.done", { id: s.id, done: s.done }).catch(toastError),
            },
          }),
        )
        .catch(toastError),
    snooze: () =>
      c
        .request("session.snooze", { id: s.id, until: Date.now() + 3600_000 })
        .then(() =>
          toast("Snoozed for an hour", {
            action: {
              label: "Undo",
              run: () => void c.request("session.snooze", { id: s.id, until: null }).catch(toastError),
            },
          }),
        )
        .catch(toastError),
    stop: () => c.request("session.stop", { id: s.id }).catch(toastError),
    remove: async (worktree: boolean) => {
      const ok = await confirm({
        title: `Remove “${titleOf(s)}”?`,
        body: worktree
          ? "Its worktree and the changes in it are deleted too. This can't be undone."
          : "The thread is removed; its worktree and branch stay on disk.",
        confirm: "Remove",
        danger: true,
      })
      if (!ok) return
      await c
        .request("session.remove", { id: s.id, worktree, safe: !worktree })
        .then(() => {
          if (location.pathname.includes(encodeURIComponent(s.id))) navigate("/", true)
          toast("Thread removed")
        })
        .catch(toastError)
    },
  }
}
