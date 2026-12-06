/** the dashboard's top line: arco, the project and its views; the project's folder and what its agents are doing. */
import { createMemo, For } from "solid-js"
import { C, sessionCounts, shortPath } from "../ui/theme.ts"
import type { Seg } from "../ui/card.tsx"
import { lead } from "../ui/icons.ts"
import { VIEWS } from "./shared.ts"
import type { DashboardState } from "./state.ts"
import { click } from "../ui/mouse.ts"

export function Header(p: { d: DashboardState }) {
  const { props, dims, view, setView, visibleSessions, conflictCount } = p.d
  const counts = createMemo(() => sessionCounts(visibleSessions()))
  const viewTab = (v: (typeof VIEWS)[number], i: number) => ` ${i + 1} ${lead(v.icon)}${v.label} `
  const countSegs = (): Seg[] => {
    const c = counts()
    const n = conflictCount()
    return [
      { text: `${c.working} working  `, fg: C.cyan },
      { text: `${c.waiting} waiting  `, fg: C.yellow },
      ...(c.attention ? [{ text: `${c.attention} need you  `, fg: C.red }] : []),
      { text: `${c.done} done`, fg: C.green },
      ...(n ? [{ text: `  ${lead("cross")}${n} conflict${n > 1 ? "s" : ""}`, fg: C.red }] : []),
    ]
  }
  /** the project's folder, shortened to the room the header leaves; left out when there's too little. */
  const headerPath = () => {
    const left = 4 + 2 + props.project.name.length + 3 + VIEWS.reduce((n, v, i) => n + viewTab(v, i).length, 0)
    const room = dims().width - 2 - left - countSegs().reduce((n, s) => n + s.text.length, 0) - 4
    return room >= 12 ? shortPath(props.project.path, room) : ""
  }
  return (
    <box flexDirection="row" height={1} flexShrink={0} backgroundColor={C.panelAlt} paddingLeft={1} paddingRight={1}>
      <text wrapMode="none">
        <b>
          <span style={{ fg: C.accent }}>arco code</span>
        </b>
        <span style={{ fg: C.text }}>{`  ${props.project.name}`}</span>
        <span>{"   "}</span>
      </text>
      <For each={VIEWS}>
        {(v, i) => (
          <text wrapMode="none" {...click(() => setView(v.id))}>
            <span style={{ fg: view() === v.id ? C.bg : C.dim, bg: view() === v.id ? C.accent : undefined }}>
              {viewTab(v, i())}
            </span>
          </text>
        )}
      </For>
      <box flexGrow={1} />
      <text wrapMode="none">
        <span style={{ fg: C.faint }}>{headerPath() ? headerPath() + "  " : ""}</span>
        <For each={countSegs()}>{(s) => <span style={{ fg: s.fg }}>{s.text}</span>}</For>
      </text>
    </box>
  )
}
