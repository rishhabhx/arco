/**
 * the screens after the start screen, as tabs: Projects (choose or add one), Accounts (the logins
 * agents run with), Skills, Activity (graphs of what the agents did), Settings (the agent,
 * account, model and effort each kind of work gets) and Agent (the arco agent's chat). 1-6 or
 * tab switch between them wherever no text is being typed. each tab is a module of this folder.
 */
import type { KeyEvent } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { For, Show } from "solid-js"
import { C } from "../ui/theme.ts"
import { lead, type IconName } from "../ui/icons.ts"
import { click } from "../ui/mouse.ts"
import { openOffer, updateBadge } from "../ui/offers.ts"

export type HomeTab = "projects" | "accounts" | "skills" | "activity" | "settings" | "agent"
export const HOME_TABS: { id: HomeTab; label: string; icon: IconName }[] = [
  { id: "projects", label: "Projects", icon: "projects" },
  { id: "accounts", label: "Accounts", icon: "accounts" },
  { id: "skills", label: "Skills", icon: "skills" },
  { id: "activity", label: "Activity", icon: "activity" },
  { id: "settings", label: "Settings", icon: "settings" },
  { id: "agent", label: "Agent", icon: "sessions" },
]

/** the tab keys, as the footers name them. */
export const TAB_KEYS = `1-${HOME_TABS.length} tabs`

/** 1 2 3 4 jump to a tab, tab and shift+tab cycle. true when the key switched tabs. */
export function tabKey(key: KeyEvent, current: HomeTab, go: (t: HomeTab) => void): boolean {
  const i = HOME_TABS.findIndex((t) => t.id === current)
  const n = HOME_TABS.length
  if (key.ctrl || key.meta) return false
  if (key.name === "tab") {
    go(HOME_TABS[(i + (key.shift ? n - 1 : 1)) % n]!.id)
    return true
  }
  const digit = Number(key.sequence)
  if (key.sequence?.length === 1 && digit >= 1 && digit <= n) {
    go(HOME_TABS[digit - 1]!.id)
    return true
  }
  return false
}

/** the tab bar: arco code, then each tab (a click opens it), a newer arco when one is out (a click opens the update screen), and what the tab says on the right. */
export function HomeHeader(props: { tab: HomeTab; right?: string; onTab?: (t: HomeTab) => void }) {
  const dims = useTerminalDimensions()
  const label = (t: (typeof HOME_TABS)[number], i: number) => ` ${i + 1} ${lead(t.icon)}${t.label} `
  /** what the tab says, cut from the front to the room the tabs and the badge leave (a path keeps its end). */
  const right = () => {
    const text = props.right ?? ""
    const used = "arco code  ".length + HOME_TABS.reduce((n, t, i) => n + label(t, i).length, 0)
    const badge = updateBadge()
    const room = dims().width - 2 - used - (badge ? badge.text.length + 2 : 0) - 1
    if (text.length <= room) return text
    return room > 1 ? `…${text.slice(text.length - room + 1)}` : ""
  }
  return (
    <box flexDirection="row" height={1} backgroundColor={C.panelAlt} paddingLeft={1} paddingRight={1}>
      <text>
        <b>
          <span style={{ fg: C.accent }}>arco code</span>
        </b>
        <span>{"  "}</span>
      </text>
      <For each={HOME_TABS}>
        {(t, i) => (
          <text {...click(() => props.onTab?.(t.id))}>
            <span style={{ fg: t.id === props.tab ? C.bg : C.dim, bg: t.id === props.tab ? C.accent : undefined }}>
              {label(t, i())}
            </span>
          </text>
        )}
      </For>
      <box flexGrow={1} />
      <Show when={updateBadge()}>
        {(b) => (
          <text {...click(() => openOffer("update"))}>
            <span style={{ fg: b().tone === "ready" ? C.green : b().tone === "out" ? C.accent : C.cyan }}>
              {b().text}
            </span>
            <span>{right() ? "  " : ""}</span>
          </text>
        )}
      </Show>
      <text fg={C.dim}>{right()}</text>
    </box>
  )
}
