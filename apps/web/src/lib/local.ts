/**
 * what this device keeps for itself in localStorage: drafts per thread, prompts sent (for ↑), layout. never what a
 * host says: that's only shown live or marked not live.
 */
import { useCallback, useSyncExternalStore } from "react"

const fns = new Map<string, Set<() => void>>()

export function readLocal<T>(key: string, fallback: T): T {
  try {
    const v = localStorage.getItem(`arco.${key}`)
    return v == null ? fallback : (JSON.parse(v) as T)
  } catch {
    return fallback
  }
}

export function writeLocal(key: string, value: unknown) {
  try {
    if (value == null || value === "") localStorage.removeItem(`arco.${key}`)
    else localStorage.setItem(`arco.${key}`, JSON.stringify(value))
  } catch {}
  for (const f of fns.get(key) ?? []) f()
}

const cache = new Map<string, { raw: string | null; value: unknown }>()

/** a value kept on this device, as React state. */
export function useLocal<T>(key: string, fallback: T): [T, (v: T) => void] {
  const subscribe = useCallback(
    (f: () => void) => {
      const set = fns.get(key) ?? new Set()
      set.add(f)
      fns.set(key, set)
      return () => set.delete(f)
    },
    [key],
  )
  const get = () => {
    const raw = localStorage.getItem(`arco.${key}`)
    const c = cache.get(key)
    if (c && c.raw === raw) return c.value as T
    const value = raw == null ? fallback : (JSON.parse(raw) as T)
    cache.set(key, { raw, value })
    return value
  }
  const value = useSyncExternalStore(subscribe, get, get)
  return [value, useCallback((v: T) => writeLocal(key, v), [key])]
}

const HISTORY = "prompts"
export function rememberPrompt(text: string) {
  const list = readLocal<string[]>(HISTORY, []).filter((x) => x !== text)
  writeLocal(HISTORY, [...list, text].slice(-100))
}
export const promptHistory = () => readLocal<string[]>(HISTORY, [])
