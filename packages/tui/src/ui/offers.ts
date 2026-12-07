/**
 * the screens arco puts over the home tabs, on its own once per start or when asked: its font (offers/font.tsx) and a
 * newer arco (offers/update.tsx). any screen opens one with openOffer; the root draws it and hands it every key before
 * any tab sees one (holdKeys), so nothing under it reacts.
 *
 * where arco's updates stand is kept here too, for the header to say so on every tab.
 */
import { createSignal, onCleanup } from "solid-js"
import type { KeyEvent } from "@opentui/core"
import type { Newer } from "@arco/core/platform/update-check"
import { VERSION } from "@arco/core/version"

export type Offer = "font" | "update"

const [offer, setOffer] = createSignal<Offer | null>(null)
/** the screen open over the tabs, if any. */
export { offer }
export const openOffer = (o: Offer) => setOffer(o)
export const closeOffer = () => setOffer(null)

export interface UpdateState {
  /** what the registry said, when it was asked. */
  newer: Newer | null
  /** a newer arco installed while this one runs (from here, or from another terminal): restarting runs it. */
  installed: string | null
  /** an update running now: the last line it printed. */
  busy: string | null
  /** how much of its download is here, 0 to 100, when that's known. */
  percent: number | null
  /** why the last update or check failed. */
  error: string | null
  /** the daemon runs an older arco until no agent is mid-turn, then restarts on this one. */
  daemonBehind: string | null
}

const [update, setUpdate] = createSignal<UpdateState>({
  newer: null,
  installed: null,
  busy: null,
  percent: null,
  error: null,
  daemonBehind: null,
})
export { update }
export const patchUpdate = (p: Partial<UpdateState>) => setUpdate((u) => ({ ...u, ...p }))

/** the header's word about updates: a restart waiting, a newer arco out, or nothing. */
export function updateBadge(): { text: string; tone: "ready" | "out" | "busy" } | null {
  const u = update()
  if (u.busy) return { text: u.percent === null ? "updating arco…" : `updating arco · ${u.percent}%`, tone: "busy" }
  if (u.installed) return { text: `↻ restart for ${u.installed}`, tone: "ready" }
  if (u.newer?.newer && !u.newer.skipped) return { text: `↑ arco ${u.newer.latest} is out`, tone: "out" }
  if (u.daemonBehind) return { text: `daemon ${u.daemonBehind} → ${VERSION} once agents finish`, tone: "busy" }
  return null
}

let holder: ((key: KeyEvent) => void) | null = null

/** an open offer takes every key while it's open. */
export function holdKeys(fn: (key: KeyEvent) => void) {
  holder = fn
  onCleanup(() => {
    if (holder === fn) holder = null
  })
}

/** gives the key to the open offer; true when one took it. */
export function passHeldKeys(key: KeyEvent): boolean {
  if (!holder) return false
  holder(key)
  return true
}
