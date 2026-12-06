/**
 * the screens after the start screen, as tabs: Projects (choose or add one), Accounts (the logins
 * agents run with), Skills, Activity (graphs of what the agents did), Settings (the agent,
 * account, model and effort each kind of work gets) and Agent (the arco agent's chat). 1-6 or
 * tab switch between them wherever no text is being typed. each tab is a module of this folder.
 */
import type { KeyEvent } from "@opentui/core"
import { For } from "solid-js"
import { C } from "../ui/theme.ts"
import { lead, type IconName } from "../ui/icons.ts"
import { click } from "../ui/mouse.ts"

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

/** the tab bar: arco code, then each tab (a click opens it), and what the tab says on the right. */
export function HomeHeader(props: { tab: HomeTab; right?: string; onTab?: (t: HomeTab) => void }) {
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
            <span
              style={{ fg: t.id === props.tab ? C.bg : C.dim, bg: t.id === props.tab ? C.accent : undefined }}
            >{` ${i() + 1} ${lead(t.icon)}${t.label} `}</span>
          </text>
        )}
      </For>
      <box flexGrow={1} />
      <text fg={C.dim}>{props.right ?? ""}</text>
    </box>
  )
}
