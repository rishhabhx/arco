/** what the dashboard shows and what's open over it: the view, typing or not, a message, a pending confirmation, the dialogs. */
import { useTerminalDimensions } from "@opentui/solid"
import { createSignal, onCleanup } from "solid-js"
import type { PickItem } from "../ui/picker.tsx"
import type { DashboardProps, View } from "./shared.ts"

export function createScreen(props: DashboardProps) {
  const { client, renderer } = props
  const dims = useTerminalDimensions()
  const [view, setView] = createSignal<View>("terminal")
  const [mode, setMode] = createSignal<"nav" | "terminal">("nav")
  /** the spinners' frame. */
  const [tick, setTick] = createSignal(0)
  const [toast, setToast] = createSignal<{ text: string; error?: boolean } | null>(null)
  /** a key pressed once that does its work when pressed again (x, m, h, A, C). */
  const [confirm, setConfirm] = createSignal<string | null>(null)
  /** the new-session form (n). */
  const [dialog, setDialog] = createSignal(false)
  /** the session being switched to another account or model (w). */
  const [switching, setSwitching] = createSignal<string | null>(null)
  /** the session whose own settings are open (e). */
  const [prefsFor, setPrefsFor] = createSignal<string | null>(null)
  /** a list over the dashboard: Ctrl+K's sessions, or ! a project's scripts. */
  const [picking, setPicking] = createSignal<{
    title: string
    items: PickItem[]
    empty: string
    pick: (i: number) => void
  } | null>(null)
  const timer = setInterval(() => setTick((t) => t + 1), 120)
  onCleanup(() => clearInterval(timer))
  /** a message in the footer for a few seconds. */
  const flash = (text: string, error = false) => {
    setToast({ text, error })
    setTimeout(() => setToast((t) => (t?.text === text ? null : t)), 4500)
  }
  /** does an action, saying in the footer what went wrong if it fails. */
  const run = async (label: string, fn: () => Promise<unknown>) => {
    try {
      await fn()
    } catch (e: any) {
      flash(`${label}: ${e?.message ?? e}${e?.next ? `  (${e.next})` : ""}`, true)
    }
  }
  return {
    props,
    client,
    renderer,
    dims,
    view,
    setView,
    mode,
    setMode,
    tick,
    toast,
    flash,
    run,
    confirm,
    setConfirm,
    dialog,
    setDialog,
    switching,
    setSwitching,
    prefsFor,
    setPrefsFor,
    picking,
    setPicking,
  }
}

export type Screen = ReturnType<typeof createScreen>
