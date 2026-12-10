// arco's service worker: makes the app installable and shows the notices a host sends by web push. it caches
// nothing: what a host says is only shown live or marked as not live, never served stale from a cache.
// each host the browser takes notifications from has its own registration of this worker (scope /push/<host>/),
// since a push subscription belongs to one host's key.
self.addEventListener("install", () => self.skipWaiting())
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()))

self.addEventListener("push", (e) => {
  let msg = { title: "arco", body: "", url: null, tag: null }
  try {
    msg = { ...msg, ...e.data.json() }
  } catch {}
  e.waitUntil(
    self.registration.showNotification(msg.title, {
      body: msg.body,
      tag: msg.tag || undefined,
      renotify: Boolean(msg.tag),
      icon: "/icon.svg",
      badge: "/icon.svg",
      data: { url: msg.url || "/" },
    }),
  )
})

self.addEventListener("notificationclick", (e) => {
  e.notification.close()
  const url = new URL(e.notification.data?.url || "/", self.location.origin).href
  e.waitUntil(
    (async () => {
      const open = await self.clients.matchAll({ type: "window", includeUncontrolled: true })
      for (const c of open) {
        if (new URL(c.url).origin !== self.location.origin) continue
        await c.focus()
        // the app routes on its own: it's told where to go rather than reloaded.
        c.postMessage({ type: "open", url: new URL(url).pathname })
        return
      }
      await self.clients.openWindow(url)
    })(),
  )
})
