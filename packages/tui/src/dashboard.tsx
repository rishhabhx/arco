/**
 * the arco dashboard for a project, in cards like the other screens.
 *
 * header: the project and its views (1 terminal, 2 diff, 3 activity), what its agents are doing.
 * left: a card of every session (status, agent@account, changes, views), and one of the files
 * agents share when they do. right: the selected session in a card whose top edge says which it
 * is: its live terminal (an embedded terminal emulator attached to the daemon's PTY), its diff, or
 * its details, usage, plan limits and events.
 *
 * sessions live in the daemon, so quitting the dashboard never stops an agent.
 *
 * its parts are in dashboard/: the state (state.ts and the modules it puts together), the keys
 * (keys.ts) and the view (view.tsx and the modules it draws).
 */
import { useKeyboard } from "@opentui/solid"
import type { DashboardProps } from "./dashboard/shared.ts"
import { createDashboard } from "./dashboard/state.ts"
import { handleKey } from "./dashboard/keys.ts"
import { DashboardView } from "./dashboard/view.tsx"

export type { DashboardProps }

export function Dashboard(props: DashboardProps) {
  const d = createDashboard(props)
  useKeyboard((key) => handleKey(d, key))
  return <DashboardView d={d} />
}
