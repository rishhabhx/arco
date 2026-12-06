/** The dashboard's view. */
import type { BoxRenderable } from "@opentui/core"
import { createMemo, For, Show } from "solid-js"
import { ADAPTERS, type SessionInfo, formatCount, summarizeUsage, TASK_TYPES } from "@arco/core"
import { AGENT_COLOR, ago, C, filetypeOf, sessionCounts, shortPath, statusLook } from "../ui/theme.ts"
import { fit, fitKeys, limitRows, right } from "../ui/meters.ts"
import { Card, FramedCard, type Seg } from "../ui/card.tsx"
import { fileLead, icon, lead, type IconName } from "../ui/icons.ts"
import { Switcher, SWITCH_H, SWITCH_W } from "./switcher.tsx"
import { whoIs } from "../ui/accounts.ts"
import { PREFS_H, PREFS_W, SessionPrefs } from "./prefs.tsx"
import { Picker } from "../ui/picker.tsx"
import { AGENTS, VIEWS, FILES_W } from "./shared.ts"
import type { Dashboard } from "./state.tsx"

/** What the dashboard draws: its header, the sessions card, the selected session, the forms over them, the keys. */
export function DashboardView(own: { d: Dashboard }) {
  const d = own.d
  const {
    accountChoices,
    client,
    conflictCount,
    conflictsFor,
    dialog,
    diff,
    diffIndex,
    diffTurn,
    dims,
    dragging,
    effortChoices,
    events,
    field,
    flash,
    form,
    formAccount,
    grouped,
    inProject,
    limitKnown,
    live,
    mainW,
    mode,
    modelCount,
    modelLabel,
    modelSetsEffort,
    ordered,
    overlapsFor,
    pane,
    picking,
    prefsFor,
    props,
    repoLabel,
    resizeSidebar,
    resumeKey,
    scope,
    selected,
    selectedId,
    setDragging,
    setForm,
    setPicking,
    setPrefsFor,
    setSelectedId,
    setSwitching,
    side,
    state,
    switching,
    syntax,
    target,
    targets,
    tick,
    toast,
    turns,
    upsert,
    view,
    visibleSessions,
  } = d

  // ---- render

  const counts = createMemo(() => sessionCounts(visibleSessions()))
  /** Text columns of a session row: the sidebar less its border and the row's padding. */
  const rowW = () => side() - 4
  /** Its pull request at a glance: #12 ✓ passing, ✗ a check failed, ! conflicts, … running. */
  const prBadge = (s: SessionInfo): { text: string; fg: string } | null => {
    const snap = (
      s.meta.pr as
        | { snapshot?: { number: number; state: string; mergeable: string; checks: Record<string, string> } | null }
        | undefined
    )?.snapshot
    if (!snap) return null
    if (snap.state === "MERGED") return { text: `#${snap.number} merged`, fg: C.purple }
    if (snap.state === "CLOSED") return { text: `#${snap.number} closed`, fg: C.faint }
    const c = Object.values(snap.checks)
    if (snap.mergeable === "CONFLICTING") return { text: `#${snap.number} ${icon("alert")}`, fg: C.yellow }
    if (c.some((x) => x === "failed")) return { text: `#${snap.number} ${icon("cross")}`, fg: C.red }
    if (c.length && c.every((x) => x === "passed")) return { text: `#${snap.number} ${icon("check")}`, fg: C.green }
    return { text: `#${snap.number}${c.length ? " …" : ""}`, fg: C.dim }
  }
  const SessionRow = (p: { s: SessionInfo; depth: number }) => {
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
      >
        {/* One line each: what doesn't fit is cut at the edge, never wrapped under the row. */}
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
  // ---- header: arco, the project, its views; the project's folder and what its agents are doing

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
  /** The project's folder, shortened to the room the header leaves; left out when there's too little. */
  const headerPath = () => {
    const left = 4 + 2 + props.project.name.length + 3 + VIEWS.reduce((n, v, i) => n + viewTab(v, i).length, 0)
    const room = dims().width - 2 - left - countSegs().reduce((n, s) => n + s.text.length, 0) - 4
    return room >= 12 ? shortPath(props.project.path, room) : ""
  }
  const Header = () => (
    <box flexDirection="row" height={1} flexShrink={0} backgroundColor={C.panelAlt} paddingLeft={1} paddingRight={1}>
      <text wrapMode="none">
        <b>
          <span style={{ fg: C.accent }}>arco code</span>
        </b>
        <span style={{ fg: C.text }}>{`  ${props.project.name}`}</span>
        <span>{"   "}</span>
        <For each={VIEWS}>
          {(v, i) => (
            <span style={{ fg: view() === v.id ? C.bg : C.dim, bg: view() === v.id ? C.accent : undefined }}>
              {viewTab(v, i())}
            </span>
          )}
        </For>
      </text>
      <box flexGrow={1} />
      <text wrapMode="none">
        <span style={{ fg: C.faint }}>{headerPath() ? headerPath() + "  " : ""}</span>
        <For each={countSegs()}>{(s) => <span style={{ fg: s.fg }}>{s.text}</span>}</For>
      </text>
    </box>
  )
  // ---- sidebar: the sessions card, and the overlaps card when agents share files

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
  const Sidebar = () => (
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
            <box paddingLeft={1} paddingRight={1} flexDirection="column" flexShrink={0}>
              <text fg={C.dim}>{`No agents in ${props.project.name} yet.`}</text>
              <text fg={C.dim}>{"Press n to start one in"}</text>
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
                <For each={g.rows}>{(row) => <SessionRow s={row.s} depth={row.depth} />}</For>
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
  // ---- main: the selected session in a card, its top edge saying which it is

  const identity = (): Seg[] => {
    const s = selected()
    if (!s)
      return [{ text: ordered().length ? "no session selected" : `no agents in ${props.project.name} yet`, fg: C.dim }]
    const extra = [
      s.meta.role && `${s.meta.role} sub-agent of ${s.parentId}`,
      s.meta.taskType,
      s.meta.model,
      s.meta.effort,
    ]
      .filter(Boolean)
      .join(" · ")
    const where = s.branch ? `${lead("branch")}${s.branch}` : s.kind === "review" ? "review snapshot" : ""
    return [
      { text: s.title, fg: C.text },
      { text: `  ${ADAPTERS[s.agent].label}`, fg: AGENT_COLOR[s.agent] ?? C.text },
      ...(extra ? [{ text: ` · ${extra}`, fg: C.faint }] : []),
      ...(where ? [{ text: `  ${where}`, fg: C.dim }] : []),
      { text: `  ${s.id}`, fg: C.faint },
    ]
  }
  const badge = (): Seg[] => (mode() === "terminal" ? [{ text: " TYPING ", fg: C.bg, bg: C.green }] : [])
  const mainHint = () => {
    const s = selected()
    if (view() === "diff")
      return `[ ] file  { } turn${diffTurn() === null ? "" : ` (${diffTurn()} of ${turns().at(-1)?.n ?? "?"})`}  g refresh`
    if (view() === "activity") return "g refresh"
    if (mode() === "terminal") return "Ctrl+] back to the dashboard"
    if (!s) return "n new"
    if (s.kind === "external") return "A adopt into arco"
    if (live(s) && limitKnown(s)) return `⏎ type into it  ${resumeKey()}`
    return live(s) ? "⏎ type into it" : "R resume"
  }
  /** A section inside the main card: its title, a note, and a rule to the card's edge. */
  const Section = (p: { icon: IconName; title: string; note?: string }) => {
    const text = () => `${lead(p.icon)}${p.title}`
    const rule = () => Math.max(2, mainW() - 4 - text().length - (p.note ? p.note.length + 2 : 0) - 1)
    return (
      <text flexShrink={0} wrapMode="none">
        <span style={{ fg: C.text }}>{text()}</span>
        <span style={{ fg: C.faint }}>{p.note ? `  ${p.note}` : ""}</span>
        <span style={{ fg: C.border }}>{" " + "─".repeat(rule())}</span>
      </text>
    )
  }
  const Main = () => (
    <FramedCard
      width={mainW()}
      title={identity()}
      right={badge()}
      hint={mainHint()}
      accent={mode() === "terminal"}
      grow
      pad={0}
    >
      <Show when={view() === "terminal"}>
        <Show when={selected()?.kind === "external"}>
          <box flexDirection="column" paddingLeft={1} paddingRight={1} flexShrink={0}>
            <text
              fg={C.text}
            >{`${ADAPTERS[selected()!.agent].label} is running ${selected()!.meta.where ? `in ${selected()!.meta.where}` : "outside arco"}.`}</text>
            <text fg={C.dim}>{`folder   ${String(selected()!.meta.cwd ?? selected()!.worktreePath)}`}</text>
            <text
              fg={C.dim}
            >{`status   ${statusLook(selected()!, 0).label}, last activity ${ago(selected()!.lastActivityAt)} ago (from its session records)`}</text>
            <text fg={C.dim}> </text>
            <text fg={C.dim}>arco didn't start this agent, so its terminal stays in that window.</text>
            <text fg={C.dim}>Its changes (2 diff) and conflicts with other agents are tracked here.</text>
            <text fg={C.dim}> </text>
            <text fg={C.accent}>
              {"A  adopt: continue this conversation in an arco terminal (close it there first)"}
            </text>
          </box>
        </Show>
        <Show when={!selected()}>
          <box flexDirection="column" paddingLeft={1} flexShrink={0}>
            <text fg={C.dim}>
              {ordered().length ? "Choose a session on the left (↑↓)." : "Press n to start an agent."}
            </text>
          </box>
        </Show>
        <box
          ref={(r: BoxRenderable) => (d.host = r)}
          flexGrow={1}
          overflow="hidden"
          backgroundColor={C.bg}
          paddingLeft={1}
          paddingRight={1}
        />
      </Show>

      <Show when={view() === "diff"}>
        <box flexDirection="row" flexGrow={1}>
          <box
            width={FILES_W}
            flexShrink={0}
            flexDirection="column"
            border={["right"]}
            borderColor={C.border}
            paddingLeft={1}
          >
            <Show when={diff()?.loading}>
              <text fg={C.dim}>Loading diff…</text>
            </Show>
            <Show when={diff()?.error}>
              <text fg={C.red}>{diff()!.error!}</text>
            </Show>
            <Show when={diff() && !diff()!.loading && !diff()!.error && diff()!.files.length === 0}>
              <text fg={C.dim}>No changes yet.</text>
            </Show>
            <For each={diff()?.files ?? []}>
              {(f) => {
                const idx = () => (diff()?.patches ?? []).findIndex((p) => p.path === f.path)
                const stat = ` +${f.additions ?? "?"} -${f.deletions ?? "?"}`
                const name = () => {
                  const room = Math.max(4, FILES_W - 2 - 4 - fileLead(f.path).length - stat.length)
                  return f.path.length > room ? "…" + f.path.slice(-(room - 1)) : f.path
                }
                return (
                  <text wrapMode="none">
                    <span style={{ fg: idx() === diffIndex() ? C.accent : C.dim }}>
                      {idx() === diffIndex() ? "▸ " : "  "}
                    </span>
                    <span style={{ fg: f.status === "A" ? C.green : f.status === "D" ? C.red : C.yellow }}>
                      {f.status + " "}
                    </span>
                    <span style={{ fg: C.dim }}>{fileLead(f.path)}</span>
                    <span style={{ fg: C.text }}>{name()}</span>
                    <span style={{ fg: C.green }}>{` +${f.additions ?? "?"}`}</span>
                    <span style={{ fg: C.red }}>{` -${f.deletions ?? "?"}`}</span>
                  </text>
                )
              }}
            </For>
            <Show when={diff()?.truncated}>
              <text fg={C.yellow}>patch truncated at 512 KiB</text>
            </Show>
          </box>
          <box flexGrow={1} overflow="hidden">
            <Show when={diff()?.patches[diffIndex()]}>
              <diff
                diff={diff()!.patches[diffIndex()]!.patch}
                view="unified"
                filetype={filetypeOf(diff()!.patches[diffIndex()]!.path)}
                syntaxStyle={syntax}
                showLineNumbers={true}
                addedBg="#12261e"
                removedBg="#2d1517"
                addedSignColor={C.green}
                removedSignColor={C.red}
                lineNumberFg={C.faint}
                width="100%"
                height="100%"
              />
            </Show>
          </box>
        </box>
      </Show>

      <Show when={view() === "activity"}>
        <scrollbox flexGrow={1}>
          <box flexDirection="column" paddingLeft={1} paddingRight={1} flexShrink={0}>
            <Show when={selected()} fallback={<text fg={C.dim}>No session selected.</text>}>
              {(() => {
                const s = selected()!
                const rows: [string, string][] = [
                  ["status", `${statusLook(s, 0).label}  (status source: ${String(s.meta.statusSource ?? "?")})`],
                  ["agent", `${ADAPTERS[s.agent].label}${s.accountId ? `  account ${s.accountId}` : ""}`],
                  ["worktree", s.worktreePath],
                  ["branch", `${s.branch ?? "-"}  (base ${s.baseRef ?? "-"})`],
                  ["agent session", s.agentSessionId ?? "unknown"],
                  ["process", s.pid ? `pid ${s.pid}` : s.exitCode !== null ? `exited ${s.exitCode}` : "-"],
                  ["views attached", String(s.attached)],
                  ["last activity", s.lastActivityAt ? `${ago(s.lastActivityAt)} ago` : "-"],
                ]
                const u = summarizeUsage([s]).sessions[0]
                // Usage in columns: labels on the left, numbers right-aligned in one column, a
                // meter per plan-limit window.
                const NUM = 9
                const tokenRows: [string, number][] = u?.tokens
                  ? (
                      [
                        ["input", u.tokens.input],
                        ["output", u.tokens.output],
                        ["cache read", u.tokens.cacheRead],
                        ["cache write", u.tokens.cacheWrite],
                        ["reasoning", u.tokens.reasoning],
                      ] as [string, number][]
                    ).filter(([k, n]) => n > 0 || k === "input" || k === "output")
                  : []
                const lower = u && u.withTokens < u.sessions ? "≥" : ""
                const cost =
                  u?.costUSD === null || !u
                    ? "unknown"
                    : `${u.costSource === "estimated" ? "~" : ""}$${u.costUSD.toFixed(2)}`
                const costNote =
                  !u || u.costUSD === null
                    ? `${ADAPTERS[s.agent].label} doesn't record it`
                    : u.costSource === "estimated"
                      ? "estimated at API prices"
                      : u.costSource
                const limitsHead = u?.limits
                  ? [u.limitsSource, u.limitsAt ? `${ago(u.limitsAt)} ago` : "", u.plan ? `${u.plan} plan` : ""]
                      .filter(Boolean)
                      .join(" · ")
                  : ""
                const meterW = Math.max(10, Math.min(24, pane().cols - 16 - NUM - 24))
                return (
                  // Never squeezed by the events below (shrunk one-line rows round to zero height).
                  <box flexDirection="column" flexShrink={0}>
                    <Section icon="sessions" title="Session" />
                    <For each={rows}>
                      {([k, v]) => (
                        <text flexShrink={0} wrapMode="none">
                          <span style={{ fg: C.dim }}>{k.padEnd(16)}</span>
                          <span style={{ fg: C.text }}>{v}</span>
                        </text>
                      )}
                    </For>
                    <Show when={s.prompt}>
                      <text
                        fg={C.dim}
                        wrapMode="none"
                      >{`prompt          ${s.prompt!.split("\n")[0]!.slice(0, pane().cols - 20)}`}</text>
                    </Show>
                    <Show when={u}>
                      <text flexShrink={0}> </text>
                      <Section icon="activity" title="Usage" note={u!.tokens ? u!.tokensSource : ""} />
                      <text flexShrink={0} wrapMode="none">
                        <span style={{ fg: C.dim }}>{"model".padEnd(16)}</span>
                        <span style={{ fg: C.text }}>{u!.models.join(", ") || String(s.meta.model ?? "unknown")}</span>
                      </text>
                      <Show
                        when={tokenRows.length}
                        fallback={
                          <text flexShrink={0} wrapMode="none">
                            <span style={{ fg: C.dim }}>{"tokens".padEnd(16)}</span>
                            <span style={{ fg: C.faint }}>{"unknown (no usage records yet)"}</span>
                          </text>
                        }
                      >
                        <For each={tokenRows}>
                          {([k, n]) => (
                            <text flexShrink={0} wrapMode="none">
                              <span style={{ fg: C.dim }}>{k.padEnd(16)}</span>
                              <span style={{ fg: C.text }}>{(lower + formatCount(n)).padStart(NUM)}</span>
                            </text>
                          )}
                        </For>
                      </Show>
                      <text flexShrink={0} wrapMode="none">
                        <span style={{ fg: C.dim }}>{"cost".padEnd(16)}</span>
                        <span style={{ fg: u!.costUSD === null ? C.faint : C.text }}>{cost.padStart(NUM)}</span>
                        <span style={{ fg: C.faint }}>{`   ${costNote}`}</span>
                      </text>
                      <text flexShrink={0}> </text>
                      <Section icon="limits" title="Plan limits" note={limitsHead} />
                      <Show
                        when={u!.limits?.length}
                        fallback={
                          <text
                            flexShrink={0}
                            fg={C.faint}
                            wrapMode="none"
                          >{`not reported by ${ADAPTERS[s.agent].label}`}</text>
                        }
                      >
                        <For each={limitRows(u!.limits, meterW)}>
                          {(l) => (
                            <text flexShrink={0} wrapMode="none">
                              <span style={{ fg: C.dim }}>{l.name.padEnd(16)}</span>
                              <Show when={l.bar} fallback={<span style={{ fg: C.border }}>{"░".repeat(meterW)}</span>}>
                                <span style={{ fg: l.bar!.color }}>{l.bar!.fill}</span>
                                <span style={{ fg: C.border }}>{l.bar!.track}</span>
                              </Show>
                              <span style={{ fg: l.bar ? C.text : C.faint }}>{`  ${l.used.padStart(NUM)}`}</span>
                              <span style={{ fg: C.faint }}>{`   ${l.reset}`}</span>
                            </text>
                          )}
                        </For>
                      </Show>
                    </Show>
                  </box>
                )
              })()}
            </Show>
            <text flexShrink={0}> </text>
            <Section icon="events" title="Events" note={events().length ? String(events().length) : "none yet"} />
            <For each={events()}>
              {(e) => (
                <text flexShrink={0} wrapMode="none">
                  <span style={{ fg: C.faint }}>{new Date(e.ts).toLocaleTimeString() + "  "}</span>
                  <span style={{ fg: C.text }}>{e.type}</span>
                  <span style={{ fg: C.dim }}>
                    {"  " + JSON.stringify(e.data).slice(0, Math.max(0, pane().cols - 30))}
                  </span>
                </text>
              )}
            </For>
          </box>
        </scrollbox>
      </Show>
    </FramedCard>
  )
  // ---- footer: the keys that fit, most useful first, back and quit always

  const keys = (): string[] => {
    const scopeKey = scope() === "all" ? `f ${props.project.name} only` : "f all projects"
    if (dialog()) return ["tab next field", "←/→ change", "⏎ start", "esc cancel"]
    if (switching()) return ["↑↓ field", "←/→ change", "⏎ switch", "esc cancel"]
    if (prefsFor()) return ["↑↓ setting", "←/→ change", "esc close"]
    if (picking()) return ["type to filter", "↑↓ choose", "⏎ pick", "esc close"]
    if (selected()?.kind === "external")
      return ["A adopt into arco", "↑↓ choose", "2 diff", "r review", "n new", scopeKey, "esc projects", "q quit"]
    return [
      "↑↓ choose",
      "⏎ type",
      "n new",
      "1 2 3 views",
      "w switch account/model",
      "e settings",
      "ctrl+k find",
      "! scripts",
      "r review",
      "a apply",
      "m merge",
      "M sync",
      "h hand off",
      "o open",
      "d done",
      "z snooze",
      "s stop",
      resumeKey(),
      "x remove",
      "C clean up",
      scopeKey,
      "< > sidebar",
      "esc projects",
      "q quit",
    ]
  }
  const footer = () =>
    mode() === "terminal"
      ? "typing into the agent · Ctrl+] back to the dashboard"
      : fitKeys(keys(), dims().width - 2, dialog() ? 1 : 2)
  return (
    <box flexDirection="column" width="100%" height="100%" backgroundColor={C.bg}>
      <Header />
      <box flexDirection="row" flexGrow={1}>
        <Sidebar />
        {/* The column between the cards is the sidebar's edge: drag it to resize. */}
        <box
          width={1}
          flexShrink={0}
          backgroundColor={dragging() ? C.accent : C.bg}
          onMouseDown={() => setDragging(true)}
          onMouseDrag={(e) => resizeSidebar(e.x)}
          onMouseDragEnd={() => setDragging(false)}
          onMouseUp={() => setDragging(false)}
        />
        <Main />
      </box>

      <box height={1} flexShrink={0} flexDirection="row" backgroundColor={C.panelAlt} paddingLeft={1}>
        <Show
          when={toast()}
          fallback={
            <text fg={C.dim} wrapMode="none">
              {footer()}
            </text>
          }
        >
          <text fg={toast()!.error ? C.red : C.green} wrapMode="none">
            {toast()!.text}
          </text>
        </Show>
      </box>

      {/* switch a session to another account, model or effort */}
      <Show when={switching() && state.sessions.find((x) => x.id === switching())}>
        <Switcher
          client={client}
          session={state.sessions.find((x) => x.id === switching())!}
          accounts={state.accounts}
          left={Math.max(2, Math.floor((dims().width - SWITCH_W) / 2))}
          top={Math.max(1, Math.floor((dims().height - SWITCH_H) / 2))}
          onClose={() => setSwitching(null)}
          onDone={(next, text) => {
            setSwitching(null)
            upsert(next)
            setSelectedId(next.id)
            flash(text)
          }}
          onError={(text) => flash(text, true)}
        />
      </Show>

      {/* a list to pick from: Ctrl+K, ! */}
      <Show when={picking()}>
        <Picker
          title={picking()!.title}
          items={picking()!.items}
          empty={picking()!.empty}
          width={Math.min(100, dims().width - 4)}
          height={Math.min(22, dims().height - 4)}
          left={Math.max(2, Math.floor((dims().width - Math.min(100, dims().width - 4)) / 2))}
          top={Math.max(1, Math.floor((dims().height - Math.min(22, dims().height - 4)) / 3))}
          onPick={(i) => picking()!.pick(i)}
          onClose={() => setPicking(null)}
        />
      </Show>

      {/* one session's own settings */}
      <Show when={prefsFor() && state.sessions.find((x) => x.id === prefsFor())}>
        <SessionPrefs
          client={client}
          session={state.sessions.find((x) => x.id === prefsFor())!}
          left={Math.max(2, Math.floor((dims().width - PREFS_W) / 2))}
          top={Math.max(1, Math.floor((dims().height - PREFS_H) / 2))}
          onClose={() => setPrefsFor(null)}
          onChange={(next, text) => {
            upsert(next)
            flash(text)
          }}
          onError={(text) => flash(text, true)}
        />
      </Show>

      {/* new session dialog */}
      <Show when={dialog()}>
        <box
          position="absolute"
          left={Math.max(2, Math.floor((dims().width - 72) / 2))}
          top={Math.max(1, Math.floor((dims().height - 19) / 2))}
          width={72}
          height={19}
          border
          borderStyle="rounded"
          borderColor={C.accent}
          title=" New agent session "
          backgroundColor={C.panelAlt}
          flexDirection="column"
          paddingLeft={1}
          paddingRight={1}
        >
          {(() => {
            const label = (i: number, text: string) => (
              <span style={{ fg: form.field === i ? C.accent : C.dim }}>
                {(form.field === i ? "▸ " : "  ") + text.padEnd(10)}
              </span>
            )
            return (
              <>
                <text>
                  {label(field("type"), "type")}
                  <span style={{ fg: form.field === field("type") ? C.accent : C.faint }}>◂ </span>
                  <span
                    style={{ fg: C.bg, bg: C.accent }}
                  >{` ${TASK_TYPES.find((t) => t.id === form.type)?.label ?? form.type} `}</span>
                  <span style={{ fg: form.field === field("type") ? C.accent : C.faint }}> ▸</span>
                  <span style={{ fg: C.faint }}>
                    {`  ${TASK_TYPES.find((t) => t.id === form.type)?.hint ?? ""}`.slice(0, 44)}
                  </span>
                </text>
                <text>
                  {label(field("agent"), "agent")}
                  <For each={AGENTS}>
                    {(a) => (
                      <span
                        style={{
                          fg: form.agent === a ? C.bg : AGENT_COLOR[a],
                          bg: form.agent === a ? AGENT_COLOR[a] : undefined,
                        }}
                      >{`${form.also.includes(a) ? "+" : " "}${a} `}</span>
                    )}
                  </For>
                </text>
                <text fg={C.faint}>
                  {form.also.filter((x) => x !== form.agent).length
                    ? `             also with ${form.also.filter((x) => x !== form.agent).join(", ")}, each in its own worktree (space on an agent adds or removes it)`
                    : "             space: give the same task to this agent too, each in its own worktree"}
                </text>
                <text>
                  {label(field("model"), "model")}
                  <Show when={form.agent !== "shell"} fallback={<span style={{ fg: C.faint }}>n/a</span>}>
                    <span style={{ fg: form.field === field("model") ? C.accent : C.faint }}>◂ </span>
                    <span style={{ fg: form.model === "default" ? C.dim : C.text }}>
                      {form.model === "default" ? `${form.agent}'s default` : form.model}
                    </span>
                    <span style={{ fg: form.field === field("model") ? C.accent : C.faint }}> ▸</span>
                    <span style={{ fg: C.faint }}>{modelCount()}</span>
                    <span style={{ fg: C.dim }}>{modelLabel()}</span>
                  </Show>
                </text>
                <text>
                  {label(field("effort"), "effort")}
                  <Show
                    when={effortChoices().length}
                    fallback={
                      <span style={{ fg: C.faint }}>
                        {form.agent === "opencode"
                          ? "n/a: OpenCode takes it in the model (provider/model#variant)"
                          : modelSetsEffort()
                            ? "n/a: this model sets its own effort"
                            : "n/a"}
                      </span>
                    }
                  >
                    <For each={effortChoices()}>
                      {(e) => (
                        <span
                          style={{
                            fg: form.effort === e ? C.bg : C.text,
                            bg: form.effort === e ? C.accent : undefined,
                          }}
                        >{` ${e} `}</span>
                      )}
                    </For>
                  </Show>
                </text>
                <text>
                  {label(field("repo"), "repo")}
                  <span style={{ fg: form.field === field("repo") ? C.accent : C.faint }}>◂ </span>
                  <span style={{ fg: C.bg, bg: target().repo ? C.purple : C.yellow }}>{` ${target().label} `}</span>
                  <span style={{ fg: form.field === field("repo") ? C.accent : C.faint }}> ▸</span>
                  <span style={{ fg: C.faint }}>
                    {targets().length > 1
                      ? `  ${Math.min(form.target, targets().length - 1) + 1} of ${targets().length}`
                      : ""}
                  </span>
                </text>
                <text>
                  {label(field("account"), "account")}
                  <Show when={form.agent !== "shell"} fallback={<span style={{ fg: C.faint }}>n/a</span>}>
                    <For each={accountChoices()}>
                      {(a) => (
                        <span
                          style={{
                            fg: form.account === a ? C.bg : C.text,
                            bg: form.account === a ? C.accent : undefined,
                          }}
                        >{` ${a} `}</span>
                      )}
                    </For>
                    <span style={{ fg: whoIs(formAccount()?.status).known ? C.dim : C.faint }}>
                      {form.account === "auto"
                        ? "  the least busy"
                        : formAccount()
                          ? `  ${whoIs(formAccount()!.status).text}`
                          : ""}
                    </span>
                  </Show>
                </text>
                <text>
                  {label(field("worktree"), "worktree")}
                  <Show
                    when={target().repo}
                    fallback={<span style={{ fg: C.faint }}>n/a: several repos can't share one worktree</span>}
                  >
                    <span style={{ fg: C.text }}>
                      {form.worktree ? "[x] new branch + worktree" : "[ ] run in the current checkout"}
                    </span>
                  </Show>
                </text>
                {/* Inputs sit on their label's row, in the column every other value uses. */}
                <box flexDirection="row">
                  <text>{label(field("title"), "title")}</text>
                  <input
                    flexGrow={1}
                    focused={form.field === field("title")}
                    value={form.title}
                    placeholder="optional, defaults to the prompt's first line"
                    onInput={(v: string) => setForm("title", v)}
                    backgroundColor={C.panel}
                    textColor={C.text}
                  />
                </box>
                <box flexDirection="row">
                  <text>{label(field("prompt"), "prompt")}</text>
                  <input
                    flexGrow={1}
                    focused={form.field === field("prompt")}
                    value={form.prompt}
                    placeholder="what should the agent do? (empty: just open it)"
                    onInput={(v: string) => setForm("prompt", v)}
                    backgroundColor={C.panel}
                    textColor={C.text}
                  />
                </box>
                <text fg={C.faint}>
                  {"\n  " +
                    (!target().repo
                      ? "runs in the project folder, across its repos"
                      : form.worktree
                        ? `runs in a new worktree next to ${target().label}, on branch arco/<title>`
                        : `runs in ${target().label}'s own checkout`)}
                </text>
              </>
            )
          })()}
        </box>
      </Show>
    </box>
  )
}
