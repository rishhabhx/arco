// arco's service worker: makes the app installable and, later, receives Web Push. it caches nothing: what a host
// says is only shown live or marked as not live, never served stale from a cache.
self.addEventListener("install", () => self.skipWaiting())
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()))
