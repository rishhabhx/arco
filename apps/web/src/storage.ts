/**
 * the browser's ClientStorage: IndexedDB, which keeps a CryptoKey as it is, so this device's private key stays
 * non-extractable: no script, this app's included, can read it out, only sign with it.
 */
import type { ClientStorage, DeviceKey, HostRecord } from "@arco/client"

const DB = "arco"
const STORE = "kv"

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1)
    req.onupgradeneeded = () => req.result.createObjectStore(STORE)
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

async function get<T>(key: string): Promise<T | undefined> {
  const db = await open()
  return new Promise((resolve, reject) => {
    const req = db.transaction(STORE, "readonly").objectStore(STORE).get(key)
    req.onsuccess = () => resolve(req.result as T | undefined)
    req.onerror = () => reject(req.error)
  })
}

async function put(key: string, value: unknown): Promise<void> {
  const db = await open()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite")
    tx.objectStore(STORE).put(value, key)
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
  })
}

export const browserStorage: ClientStorage = {
  loadKey: async () => (await get<DeviceKey>("deviceKey")) ?? null,
  saveKey: (key) => put("deviceKey", key),
  loadHosts: async () => (await get<HostRecord[]>("hosts")) ?? [],
  saveHosts: (hosts) => put("hosts", hosts),
}

/** a name for this device, as the host lists it: the browser and system, roughly. */
export function deviceLabel(): string {
  const ua = navigator.userAgent
  const os = /iPhone/.test(ua)
    ? "iPhone"
    : /iPad/.test(ua)
      ? "iPad"
      : /Android/.test(ua)
        ? "Android"
        : /Mac/.test(ua)
          ? "Mac"
          : /Windows/.test(ua)
            ? "Windows"
            : /Linux/.test(ua)
              ? "Linux"
              : "device"
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /Chrome\//.test(ua)
      ? "Chrome"
      : /Firefox\//.test(ua)
        ? "Firefox"
        : /Safari\//.test(ua)
          ? "Safari"
          : "browser"
  return `${os} · ${browser}`
}
