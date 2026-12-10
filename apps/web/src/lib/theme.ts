/** light, dark or the system's, kept on this device. */
import { useSyncExternalStore } from "react"

export type ThemePref = "light" | "dark" | "system"
const KEY = "arco.theme"
const media = window.matchMedia("(prefers-color-scheme: dark)")
let pref: ThemePref = (localStorage.getItem(KEY) as ThemePref) || "system"
const fns = new Set<() => void>()

function apply() {
  const dark = pref === "dark" || (pref === "system" && media.matches)
  document.documentElement.classList.toggle("dark", dark)
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", dark ? "#121214" : "#fafafa")
}
apply()
media.addEventListener("change", apply)

export function setTheme(p: ThemePref) {
  pref = p
  localStorage.setItem(KEY, p)
  apply()
  for (const f of fns) f()
}

export function useTheme(): ThemePref {
  return useSyncExternalStore(
    (f) => {
      fns.add(f)
      return () => fns.delete(f)
    },
    () => pref,
  )
}
