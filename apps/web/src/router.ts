/** the app's few routes, in the path (the fragment carries pairing links): / , /add, /s/<host>/<session>. */
import { useSyncExternalStore } from "react"

export type Route = { name: "home" } | { name: "add" } | { name: "session"; hostId: string; sessionId: string }

function parse(pathname: string): Route {
  const m = pathname.match(/^\/s\/([^/]+)\/([^/]+)\/?$/)
  if (m) return { name: "session", hostId: decodeURIComponent(m[1]!), sessionId: decodeURIComponent(m[2]!) }
  if (pathname === "/add") return { name: "add" }
  return { name: "home" }
}

const listeners = new Set<() => void>()
let current = parse(location.pathname)
window.addEventListener("popstate", () => {
  current = parse(location.pathname)
  for (const fn of listeners) fn()
})

export function navigate(path: string, replace = false) {
  if (replace) history.replaceState(null, "", path)
  else history.pushState(null, "", path)
  current = parse(location.pathname)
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

export const sessionPath = (hostId: string, sessionId: string) =>
  `/s/${encodeURIComponent(hostId)}/${encodeURIComponent(sessionId)}`
