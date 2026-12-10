/** threads chosen together in the sidebar (ctrl/⌘+click, shift+click for a range), to act on at once. */
import type { HostView } from "@arco/client"
import type { SessionInfo } from "@arco/core/types"
import { useSyncExternalStore } from "react"

export interface Picked {
  host: HostView
  s: SessionInfo
}

const keyOf = (host: HostView, id: string) => `${host.host.hostId}\u0000${id}`

let picked = new Map<string, Picked>()
/** the last thread clicked, where a shift+click range starts. */
let anchor: string | null = null
const listeners = new Set<() => void>()
const emit = () => {
  for (const fn of listeners) fn()
}

export const selection = {
  has: (host: HostView, id: string) => picked.has(keyOf(host, id)),
  list: () => [...picked.values()],
  toggle(host: HostView, s: SessionInfo) {
    const k = keyOf(host, s.id)
    picked = new Map(picked)
    if (picked.has(k)) picked.delete(k)
    else picked.set(k, { host, s })
    anchor = k
    emit()
  },
  /** from the last clicked to this one, in the order the sidebar shows them. */
  range(host: HostView, s: SessionInfo, shown: Picked[]) {
    const keys = shown.map((p) => keyOf(p.host, p.s.id))
    const to = keys.indexOf(keyOf(host, s.id))
    const from = anchor ? keys.indexOf(anchor) : -1
    if (to < 0) return
    picked = new Map(picked)
    const [a, b] = from < 0 ? [to, to] : from < to ? [from, to] : [to, from]
    for (let i = a; i <= b; i++) picked.set(keys[i]!, shown[i]!)
    anchor = keys[to]!
    emit()
  },
  clear() {
    if (!picked.size) return
    picked = new Map()
    anchor = null
    emit()
  },
  /** threads gone from their host leave the selection. */
  keep(alive: (p: Picked) => SessionInfo | null) {
    let changed = false
    const next = new Map<string, Picked>()
    for (const [k, p] of picked) {
      const s = alive(p)
      if (s) next.set(k, s === p.s ? p : { host: p.host, s })
      if (s !== p.s) changed = true
    }
    if (changed) {
      picked = next
      emit()
    }
  },
}

const subscribe = (fn: () => void) => {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

export function useSelection(): Map<string, Picked> {
  return useSyncExternalStore(subscribe, () => picked)
}
