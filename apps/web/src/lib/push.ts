/**
 * web push to this browser, per host: a registration of the service worker for each host (its own scope, since a
 * subscription is tied to one host's key), subscribed with that host's key and handed to it.
 */
import type { HostView } from "@arco/client"

export const pushSupported = () =>
  typeof window !== "undefined" && window.isSecureContext && "serviceWorker" in navigator && "PushManager" in window

const scopeOf = (h: HostView) => `/push/${encodeURIComponent(h.host.hostId)}/`

async function registration(h: HostView, create: boolean): Promise<ServiceWorkerRegistration | null> {
  const found = await navigator.serviceWorker.getRegistration(scopeOf(h))
  // getRegistration matches the longest scope that covers the url: only this host's own counts.
  if (found && new URL(found.scope).pathname === scopeOf(h)) return found
  if (!create) return null
  const reg = await navigator.serviceWorker.register("/sw.js", { scope: scopeOf(h) })
  await new Promise<void>((resolve) => {
    const w = reg.installing ?? reg.waiting
    if (!w || reg.active) return resolve()
    w.addEventListener("statechange", () => w.state === "activated" && resolve())
  })
  return reg
}

export async function pushState(h: HostView): Promise<boolean> {
  if (!pushSupported()) return false
  const reg = await registration(h, false)
  return Boolean(await reg?.pushManager.getSubscription())
}

export async function enablePush(h: HostView): Promise<void> {
  if ((await Notification.requestPermission()) !== "granted")
    throw new Error("This browser blocks notifications for arco.")
  const { publicKey } = await h.conn.request("push.key")
  const reg = (await registration(h, true))!
  let sub = await reg.pushManager.getSubscription()
  // made with another key (the host's store was reset): made again.
  if (sub && b64(sub.options.applicationServerKey) !== publicKey) {
    await sub.unsubscribe()
    sub = null
  }
  sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: publicKey })
  const json = sub.toJSON()
  await h.conn.request("push.subscribe", { endpoint: sub.endpoint, p256dh: json.keys?.p256dh, auth: json.keys?.auth })
}

export async function disablePush(h: HostView): Promise<void> {
  const reg = await registration(h, false)
  const sub = await reg?.pushManager.getSubscription()
  if (sub) {
    await h.conn.request("push.unsubscribe", { endpoint: sub.endpoint }).catch(() => {})
    await sub.unsubscribe()
  }
  await reg?.unregister()
}

function b64(key: ArrayBuffer | null): string | null {
  if (!key) return null
  let s = ""
  for (const b of new Uint8Array(key)) s += String.fromCharCode(b)
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

/** a click on a notification while the app is open: the worker says where to go. */
export function listenForOpens(go: (path: string) => void) {
  if (!("serviceWorker" in navigator)) return
  navigator.serviceWorker.addEventListener("message", (e) => {
    if (e.data?.type === "open" && typeof e.data.url === "string" && e.data.url.startsWith("/")) go(e.data.url)
  })
  navigator.serviceWorker.startMessages()
}
