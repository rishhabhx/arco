/**
 * the app's one catalog of hosts (packages/client) and the hooks React reads it with. the catalog wakes its
 * connections when the app comes back to the foreground or the network changes: each probes before replacing.
 */
import { Catalog, type HostView, type Observable } from "@arco/client"
import type { ProjectInfo, SessionInfo } from "@arco/core/types"
import { useMemo, useRef, useSyncExternalStore } from "react"
import { projectPathOf } from "./lib/session.ts"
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

export const useHosts = () => useObservable(catalog.hosts)

const NO_HOST = { get: () => null, subscribe: () => () => {} } as unknown as Observable<{ phase: string } | null>

/** whether a host's connection is live now; false with no host. */
export function useLive(host: HostView | undefined | null): boolean {
  const state = (host?.conn.state as Observable<{ phase: string } | null> | undefined) ?? NO_HOST
  return useObservable(state)?.phase === "live"
}

/** several observables read together, as one array that changes only when one of them does. */
function useMany<T>(list: Observable<T>[]): T[] {
  const cache = useRef<T[] | null>(null)
  const subscribe = useMemo(
    () => (fn: () => void) => {
      const offs = list.map((o) => o.subscribe(fn))
      return () => {
        for (const off of offs) off()
      }
    },
    [list],
  )
  const get = () => {
    const now = list.map((o) => o.get())
    const was = cache.current
    if (was && was.length === now.length && was.every((v, i) => v === now[i])) return was
    cache.current = now
    return now
  }
  return useSyncExternalStore(subscribe, get, get)
}

export interface Thread {
  host: HostView
  session: SessionInfo
}

export interface ProjectGroup {
  host: HostView
  /** null: sessions in a folder that isn't one of the host's projects. */
  project: ProjectInfo | null
  path: string
  name: string
  threads: SessionInfo[]
}

const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()

/** every host's threads, grouped by project (the host's projects first, then other folders). */
export function useWorkspace() {
  const hosts = useHosts()
  const sessionObs = useMemo(() => hosts.map((h) => h.sessions), [hosts])
  const projectObs = useMemo(() => hosts.map((h) => h.projects), [hosts])
  const sessions = useMany(sessionObs)
  const projects = useMany(projectObs)
  return useMemo(() => {
    const groups: ProjectGroup[] = []
    const threads: Thread[] = []
    hosts.forEach((host, i) => {
      // a thread's own shells and sub-agents show inside it, not as threads of their own.
      const list = (sessions[i]?.sessions ?? []).filter((s) => s.kind !== "login" && !s.parentId)
      const projs = projects[i]?.projects ?? []
      const byPath = new Map<string, ProjectGroup>()
      for (const p of [...projs].sort((a, b) => (b.openedAt ?? b.createdAt) - (a.openedAt ?? a.createdAt))) {
        const g: ProjectGroup = { host, project: p, path: p.path, name: p.name, threads: [] }
        byPath.set(norm(p.path), g)
        groups.push(g)
      }
      for (const s of list) {
        threads.push({ host, session: s })
        const path = projectPathOf(s)
        const key = norm(path)
        // a session in a project's folder or below it belongs to that project.
        let g = byPath.get(key)
        if (!g) for (const [k, v] of byPath) if (v.project && key.startsWith(`${k}/`)) g = v
        if (!g) {
          g = { host, project: null, path, name: path.split("/").filter(Boolean).pop() ?? "Other", threads: [] }
          byPath.set(key, g)
          groups.push(g)
        }
        g.threads.push(s)
      }
    })
    for (const g of groups)
      g.threads.sort((a, b) => (b.lastActivityAt ?? b.updatedAt) - (a.lastActivityAt ?? a.updatedAt))
    return {
      hosts,
      groups,
      threads,
      synced: hosts.every((_, i) => sessions[i]?.synced),
    }
  }, [hosts, sessions, projects])
}

export function useThread(
  hostId: string,
  sessionId: string,
): { host: HostView | undefined; session: SessionInfo | undefined; synced: boolean } {
  const hosts = useHosts()
  const host = hosts.find((h) => h.host.hostId === hostId)
  const empty = useMemo(() => ({ subscribe: () => () => {}, get: () => null }) as unknown as Observable<null>, [])
  const st = useObservable((host?.sessions ?? empty) as Observable<{ sessions: SessionInfo[]; synced: boolean } | null>)
  return { host, session: st?.sessions.find((s) => s.id === sessionId), synced: Boolean(st?.synced) }
}
