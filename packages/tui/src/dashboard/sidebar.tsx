/** the dashboard's left side: the sessions card, grouped by repository, and the overlaps card when agents share files. */
import { createMemo, For, Show } from "solid-js"
import type { SessionInfo } from "@arco/core"
import { AGENT_COLOR, C, statusLook } from "../ui/theme.ts"
import { fit, right } from "../ui/meters.ts"
import { Card } from "../ui/card.tsx"
import { icon, lead, type IconName } from "../ui/icons.ts"
import type { DashboardState } from "./state.ts"
import { rowClick } from "../ui/mouse.ts"

type PrSnap = { number: number; state: string; mergeable: string; checks: Record<string, string> }

/**
 * its pull request at a glance: #12 ✓ passing, ✗ a check failed, ! conflicts, … running. a task across several
 * repositories has one in each: each one's number and mark, in the colour of the one that most needs a look.
 */
function prBadge(s: SessionInfo): { text: string; fg: string } | null {
  type W = { snapshot?: PrSnap | null } | null | undefined
  const prs = s.meta.prs as Record<string, W> | null | undefined
  const all = (prs ? Object.values(prs) : [s.meta.pr as W])
    .map((w) => w?.snapshot)
    .filter((x): x is PrSnap => Boolean(x))
  const each = all.map(oneBadge)
  if (each.length < 2) return each[0] ?? null
  const urgent = [C.red, C.yellow, C.dim, C.green, C.purple, C.faint]
  return {
    text: each.map((b) => b.text.replace(" merged", ` ${icon("check")}`).replace(" closed", "")).join(" "),
    fg: urgent.find((c) => each.some((b) => b.fg === c)) ?? C.dim,
  }
}

function oneBadge(snap: PrSnap): { text: string; fg: string } {
  if (snap.state === "MERGED") return { text: `#${snap.number} merged`, fg: C.purple }
  if (snap.state === "CLOSED") return { text: `#${snap.number} closed`, fg: C.faint }
  const c = Object.values(snap.checks)
  if (snap.mergeable === "CONFLICTING") return { text: `#${snap.number} ${icon("alert")}`, fg: C.yellow }
  if (c.some((x) => x === "failed")) return { text: `#${snap.number} ${icon("cross")}`, fg: C.red }
  if (c.length && c.every((x) => x === "passed")) return { text: `#${snap.number} ${icon("check")}`, fg: C.green }
  return { text: `#${snap.number}${c.length ? " …" : ""}`, fg: C.dim }
}

/** a session in two lines: status and title; agent@account, what it changed, views, conflicts, queue, PR, review. */
function SessionRow(p: { d: DashboardState; s: SessionInfo; depth: number }) {
  const { tick, selectedId, side, conflictsFor, overlapsFor } = p.d
  /** text columns of a session row: the sidebar less its border and the row's padding. */
  const rowW = () => side() - 4
  const look = () => statusLook(p.s, tick())
  const isSel = () => p.s.id === selectedId()
  const changed = () => p.s.meta.changed as { files: number; plus: number; minus: number } | undefined
  const acct = () => (p.s.accountId && !p.s.accountId.endsWith(":default") ? `@${p.s.accountId.split(":")[1]}` : "")
  const flag = (): IconName | null =>
    conflictsFor(p.s.id).length ? "cross" : overlapsFor(p.s.id).length ? "alert" : null
  return (
    <box
      flexDirection="column"
      flexShrink={0}
      backgroundColor={isSel() ? C.selection : undefined}
      paddingLeft={1 + p.depth * 2}
      paddingRight={1}
      {...rowClick(
        isSel,
        () => {
          // typing into another session's terminal: back to the dashboard's keys first.
          if (p.d.mode() === "terminal") p.d.leaveTerminal()
          p.d.setSelectedId(p.s.id)
        },
        () => {
          p.d.setView("terminal")
          setTimeout(p.d.enterTerminal, 50)
        },
      )}
    >
      {/* one line each: what doesn't fit is cut at the edge, never wrapped under the row. */}
      <text wrapMode="none">
        <span style={{ fg: look().color }}>{look().glyph + " "}</span>
        <span style={{ fg: C.text }}>
          {((p.depth ? "↳ " : "") + p.s.title).slice(0, Math.max(1, rowW() - p.depth * 2 - 2))}
        </span>
      </text>
      <text wrapMode="none">
        <span style={{ fg: AGENT_COLOR[p.s.agent] }}>{"  " + p.s.agent + acct()}</span>
        <Show when={p.s.kind === "external"}>
          <span style={{ fg: C.dim }}>{` ${lead("external")}${String(p.s.meta.where ?? "outside")}`}</span>
        </Show>
        <Show when={p.s.meta.role}>
          <span style={{ fg: C.purple }}>{` ${p.s.meta.role === "build" ? "build" : "research"}`}</span>
        </Show>
        <span style={{ fg: C.dim }}>{` ${look().label}`}</span>
        <Show when={changed()}>
          <span style={{ fg: C.green }}>{` +${changed()!.plus}`}</span>
          <span style={{ fg: C.red }}>{` -${changed()!.minus}`}</span>
        </Show>
        <Show when={p.s.attached > 0}>
          <span style={{ fg: C.purple }}>{` ${icon("views")}${p.s.attached}`}</span>
        </Show>
        <Show when={flag()}>
          <span style={{ fg: flag() === "cross" ? C.red : C.yellow }}>{` ${icon(flag()!)}`}</span>
        </Show>
        <Show when={Array.isArray(p.s.meta.queue) && (p.s.meta.queue as unknown[]).length}>
          <span style={{ fg: C.accent }}>{` +${(p.s.meta.queue as unknown[]).length} queued`}</span>
        </Show>
        <Show when={prBadge(p.s)}>
          <span style={{ fg: prBadge(p.s)!.fg }}>{` ${prBadge(p.s)!.text}`}</span>
        </Show>
        <Show when={p.s.meta.reviewReadyId || p.s.meta.reviewReady}>
          <span
            style={{ fg: C.accent }}
          >{` ${lead("review")}review:${(p.s.meta.reviewVerdict ?? p.s.meta.verdict ?? "ready") as string}`}</span>
        </Show>
      </text>
    </box>
  )
}

export function Sidebar(p: { d: DashboardState }) {
  const { props, state, side, ordered, grouped, scope, inProject, repoLabel } = p.d
  const rowW = () => side() - 4
  const overlapItems = createMemo(() => {
    const w = side() - 4
    const items: { glyph: string; color: string; text: string; note: string }[] = []
    for (const sh of state.conflicts.flatMap((r) => r.shared ?? []).slice(0, 3)) {
      items.push({
        glyph: icon("alert"),
        color: C.red,
        text: `${sh.sessions.length} agents, one checkout`,
        note: ` ${repoLabel(sh.path)}`,
      })
    }
    for (const o of state.conflicts.flatMap((r) => r.overlaps).slice(0, 6)) {
      const hard = state.conflicts.some((r) => r.conflicts.some((c) => c.files.includes(o.path)))
      const note = ` ${o.sessions.join(",")}`
      const room = Math.max(4, w - 2 - note.length)
      items.push({
        glyph: icon(hard ? "cross" : "alert"),
        color: hard ? C.red : C.yellow,
        text: o.path.length > room ? "…" + o.path.slice(-(room - 1)) : o.path,
        note,
      })
    }
    for (const b of state.conflicts.flatMap((r) => r.baseConflicts).slice(0, 3)) {
      items.push({
        glyph: icon("cross"),
        color: C.red,
        text: `${b.session} vs ${b.baseRef}`,
        note: `: ${b.files.length} file(s)`,
      })
    }
    return items
  })
  return (
    <box width={side()} flexShrink={0} flexDirection="column">
      <Card
        title={`Sessions · ${ordered().length}${scope() === "all" ? " · every project" : ""}`}
        icon="sessions"
        hint="n new"
        width={side()}
        grow
        pad={0}
      >
        <scrollbox flexGrow={1}>
          <Show when={ordered().length === 0}>
            <box
              paddingLeft={1}
              paddingRight={1}
              flexDirection="column"
              flexShrink={0}
              {...rowClick(
                () => false,
                () => p.d.openDialog(),
              )}
            >
              <text fg={C.dim}>{`No agents in ${props.project.name} yet.`}</text>
              <text fg={C.dim}>{"Press n (or click) to start one in"}</text>
              <text fg={C.dim}>{props.project.repos.length > 1 ? "any of its repos." : "its own worktree."}</text>
            </box>
          </Show>
          <For each={grouped()}>
            {(g) => (
              <box flexDirection="column" flexShrink={0}>
                <text wrapMode="none">
                  <span style={{ fg: inProject(g.path) ? C.accent : C.purple }}>
                    {" " + fit(lead("group") + repoLabel(g.path), rowW() - 3)}
                  </span>
                  <span style={{ fg: C.faint }}>{right(String(g.rows.length), 3) + " "}</span>
                </text>
                <For each={g.rows}>{(row) => <SessionRow d={p.d} s={row.s} depth={row.depth} />}</For>
              </box>
            )}
          </For>
        </scrollbox>
      </Card>
      <Show when={overlapItems().length}>
        <Card title={`Overlaps · ${overlapItems().length}`} icon="alert" width={side()}>
          <For each={overlapItems().slice(0, 8)}>
            {(o) => (
              <text wrapMode="none">
                <span style={{ fg: o.color }}>{o.glyph + " "}</span>
                <span style={{ fg: C.text }}>{o.text}</span>
                <span style={{ fg: C.dim }}>{o.note}</span>
              </text>
            )}
          </For>
        </Card>
      </Show>
    </box>
  )
}
