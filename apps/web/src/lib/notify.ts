/**
 * telling the user a thread needs them, while the app is open: the tab's title counts them, and a browser
 * notification says which (when allowed, and the thread isn't the one in front of them). Web Push, for when the
 * app is closed, comes later.
 */
import type { SessionInfo } from "@arco/core/types"
import { navigate, threadPath } from "../router.ts"
import { catalog } from "../state.ts"
import { readLocal } from "./local.ts"
import { needOf, statusText, titleOf } from "./session.ts"

const was = new Map<string, string>()
let started = false

export const notificationsOn = () =>
  readLocal<boolean>("notify", true) && typeof Notification !== "undefined" && Notification.permission === "granted"

function onSessions(hostId: string, label: string, sessions: SessionInfo[], synced: boolean) {
  for (const s of sessions) {
    const key = `${hostId}:${s.id}`
    const need = needOf(s)
    const before = was.get(key)
    was.set(key, need)
    if (!synced || before === undefined || before === need || s.parentId) continue
    const finished = before === "working" && (need === "idle" || need === "done")
    if (need !== "you" && need !== "failed" && !finished) continue
    const here = document.visibilityState === "visible" && location.pathname === threadPath(hostId, s.id)
    if (here || !notificationsOn()) continue
    const n = new Notification(titleOf(s), {
      body: finished ? `Finished · ${label}` : `${statusText(s)} · ${label}`,
      tag: key,
      icon: "/icon.svg",
    })
    n.onclick = () => {
      window.focus()
      navigate(threadPath(hostId, s.id))
      n.close()
    }
  }
  updateTitle()
}

function updateTitle() {
  let n = 0
  for (const h of catalog.hosts.get())
    for (const s of h.sessions.get().sessions) if (!s.parentId && needOf(s) === "you") n++
  document.title = n ? `(${n}) arco` : "arco"
}

export function startNotifications() {
  if (started) return
  started = true
  const watched = new Set<string>()
  const watch = () => {
    for (const h of catalog.hosts.get()) {
      if (watched.has(h.host.hostId)) continue
      watched.add(h.host.hostId)
      const f = () => {
        const st = h.sessions.get()
        onSessions(h.host.hostId, h.host.label, st.sessions, st.synced)
      }
      h.sessions.subscribe(f)
      f()
    }
  }
  catalog.hosts.subscribe(watch)
  watch()
}

export async function askNotifications(): Promise<NotificationPermission> {
  if (typeof Notification === "undefined") return "denied"
  return Notification.requestPermission()
}
