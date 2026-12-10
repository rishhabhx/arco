/** the app's routes, in the path (the fragment carries pairing links). */
import { useSyncExternalStore } from "react"

export type Route =
  | { name: "home" }
  | { name: "new"; hostId: string | null; project: string | null }
  | { name: "add" }
  | { name: "settings"; section: string }
  | { name: "pulls" }
  | { name: "runs" }
  | { name: "activity" }
  | { name: "issues" }
  | { name: "thread"; hostId: string; sessionId: string }

function parse(): Route {
  const p = location.pathname
  const m = p.match(/^\/t\/([^/]+)\/([^/]+)\/?$/)
  if (m) return { name: "thread", hostId: decodeURIComponent(m[1]!), sessionId: decodeURIComponent(m[2]!) }
  if (p === "/new") {
    const q = new URLSearchParams(location.search)
    return { name: "new", hostId: q.get("host"), project: q.get("project") }
  }
  if (p === "/add") return { name: "add" }
  if (p === "/pulls") return { name: "pulls" }
  if (p === "/runs") return { name: "runs" }
  if (p === "/activity") return { name: "activity" }
  if (p === "/issues") return { name: "issues" }
  const s = p.match(/^\/settings(?:\/([a-z-]+))?\/?$/)
  if (s) return { name: "settings", section: s[1] ?? "general" }
  return { name: "home" }
}

const listeners = new Set<() => void>()
let current = parse()
window.addEventListener("popstate", () => {
  current = parse()
  for (const fn of listeners) fn()
})

export function navigate(path: string, replace = false) {
  if (path === location.pathname + location.search) return
  if (replace) history.replaceState(null, "", path)
  else history.pushState(null, "", path)
  current = parse()
  for (const fn of listeners) fn()
}

export function useRoute(): Route {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    () => current,
  )
}

export const threadPath = (hostId: string, sessionId: string) =>
  `/t/${encodeURIComponent(hostId)}/${encodeURIComponent(sessionId)}`

export const newPath = (hostId?: string | null, project?: string | null) => {
  const q = new URLSearchParams()
  if (hostId) q.set("host", hostId)
  if (project) q.set("project", project)
  const s = q.toString()
  return s ? `/new?${s}` : "/new"
}
