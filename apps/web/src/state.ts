/**
 * the app's one catalog of hosts (packages/client) and the hooks React reads it with. the catalog wakes its
 * connections when the app comes back to the foreground or the network changes: each probes before replacing.
 */
import { useCallback, useRef, useSyncExternalStore } from "react"
import { Catalog, type Observable, type SessionsState } from "@arco/client"
import { browserStorage, deviceLabel } from "./storage.ts"

export const catalog = new Catalog(browserStorage, { client: "web", label: deviceLabel(), platform: "web" })

export const ready = catalog.open()

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") catalog.wake()
})
window.addEventListener("online", () => catalog.wake())
window.addEventListener("pageshow", () => catalog.wake())

export function useObservable<T>(o: Observable<T>): T {
  return useSyncExternalStore(o.subscribe, o.get, o.get)
}

/** every host's sessions, read again when any host's list or the hosts themselves change. */
export function useAllSessions() {
  const hosts = useObservable(catalog.hosts)
  const cache = useRef<SessionsState[] | null>(null)
  const subscribe = useCallback(
    (fn: () => void) => {
      const offs = hosts.map((h) => h.sessions.subscribe(fn))
      return () => {
        for (const off of offs) off()
      }
    },
    [hosts],
  )
  const get = () => {
    const now = hosts.map((h) => h.sessions.get())
    const was = cache.current
    if (was && was.length === now.length && was.every((v, i) => v === now[i])) return was
    cache.current = now
    return now
  }
  const lists = useSyncExternalStore(subscribe, get, get)
  return { hosts, lists }
}
