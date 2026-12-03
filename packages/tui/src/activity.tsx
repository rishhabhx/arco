/**
 * The Activity tab: what the agents did over the last two weeks, as graphs.
 *   Work over time     prompts, finished turns or tokens per day, stacked by agent
 *   Tokens and cost    per account: a daily sparkline, totals, cost and plan limits
 *   Projects           which projects were busiest, and what runs in them now
 *   Reviews and merges reviews asked for, verdicts, merges and pull requests per day
 * Numbers that aren't known show as unknown, never as zero. Every table keeps its columns: names
 * padded, numbers right-aligned, graphs on one baseline.
 */
import type { KeyEvent } from "@opentui/core"
import { useKeyboard, useTerminalDimensions } from "@opentui/solid"
import { createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js"
import {
  ActivityScanner,
  buildActivity,
  formatCount,
  lastDays,
  watchRoots,
  type AccountInfo,
  type ActivityEvent,
  type ActivityReport,
  type ArcoClient,
  type ProjectView,
  type SessionInfo,
} from "@arco/core"
import { AGENT_COLOR, C } from "./theme.ts"
import { HomeHeader, tabKey, type HomeTab } from "./home.tsx"
import { fit, limitRows, right, runs, sparkCells, type Cell } from "./meters.ts"

const DAYS = 14
type Metric = "prompts" | "turns" | "tokens"
const METRICS: Metric[] = ["prompts", "turns", "tokens"]
const BLOCKS = [" ", "▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"]
/** Label column of the work chart, "  139 ┤": numbers right-aligned against the axis. */
const AXIS_W = 7

// One scanner for the process: going back to the tab only reads what the agents wrote since.
const scanner = new ActivityScanner()

const sum = (xs: (number | null)[]) => xs.reduce<number>((n, v) => n + (v ?? 0), 0)
const known = (xs: (number | null)[]) => xs.some((v) => v !== null)
const fmt = (n: number) => formatCount(n)
const agentColor = (agent: string | null) => AGENT_COLOR[agent ?? ""] ?? C.text

/** A column chart, one column per day, each stacked by series; rows top to bottom. */
export function stackedColumns(series: { values: (number | null)[]; color: string }[], days: number, height: number, colW: number): { rows: Cell[][]; max: number } {
  const totals = Array.from({ length: days }, (_, d) => series.reduce((n, s) => n + (s.values[d] ?? 0), 0))
  const max = Math.max(1, ...totals)
  const rows: Cell[][] = Array.from({ length: height }, () => [])
  for (let d = 0; d < days; d++) {
    // Each series' span in eighths of a row, bottom up.
    const spans: { from: number; to: number; color: string }[] = []
    let at = 0
    for (const s of series) {
      const h = ((s.values[d] ?? 0) / max) * height * 8
      if (h > 0) spans.push({ from: at, to: at + h, color: s.color })
      at += h
    }
    // A day with any work shows at least a sliver.
    const top = at > 0 ? Math.max(1, Math.round(at)) : 0
    for (let r = 0; r < height; r++) {
      const lo = (height - 1 - r) * 8
      const covered = Math.min(8, Math.max(0, top - lo))
      const mid = lo + covered / 2
      const span = spans.find((sp) => mid >= sp.from && mid < sp.to) ?? spans[spans.length - 1]
      const cell = { ch: covered ? BLOCKS[covered]! : " ", fg: span?.color ?? C.faint }
      for (let k = 0; k < colW - 1; k++) rows[r]!.push(cell)
      rows[r]!.push({ ch: " ", fg: C.faint })
    }
  }
  return { rows, max }
}

export function Activity(props: { client: ArcoClient; tab: HomeTab; onTab: (t: HomeTab) => void; onBack: () => void; onQuit: () => void }) {
  const dims = useTerminalDimensions()
  const width = () => Math.max(60, Math.min(140, dims().width - 4))
  const [report, setReport] = createSignal<ActivityReport | null>(null)
  const [error, setError] = createSignal<string | null>(null)
  const [metric, setMetric] = createSignal<Metric>("prompts")
  const [loading, setLoading] = createSignal(true)

  const load = async () => {
    try {
      const since = new Date(lastDays(DAYS)[0]! + "T00:00:00").getTime()
      const [sessions, projects, accounts, events] = (await Promise.all([
        props.client.request("session.list"),
        props.client.request("project.list").catch(() => []),
        props.client.request("account.list"),
        props.client.request("activity.events", { since }).catch(() => []),
      ])) as [SessionInfo[], ProjectView[], AccountInfo[], ActivityEvent[]]
      const records = await scanner.scan(watchRoots({ listAccounts: () => accounts }), DAYS)
      setReport(buildActivity({ days: DAYS, records, sessions, events, projects, accounts }))
      setError(null)
    } catch (e: any) {
      setError(e?.message ?? String(e))
    } finally {
      setLoading(false)
    }
  }
  onMount(() => void load())
  const timer = setInterval(() => void load(), 15_000)
  onCleanup(() => clearInterval(timer))

  useKeyboard((key: KeyEvent) => {
    if (props.tab !== "activity") return
    key.stopPropagation()
    key.preventDefault()
    if (key.ctrl && key.name === "c") return props.onQuit()
    if (tabKey(key, props.tab, props.onTab)) return
    if (key.name === "m") return setMetric((m) => METRICS[(METRICS.indexOf(m) + 1) % METRICS.length]!)
    if (key.name === "g") {
      setLoading(true)
      return void load()
    }
    if (key.name === "escape") return props.onBack()
    if (key.name === "q") return props.onQuit()
  })

  // ---- layout
  const wide = () => width() >= 120
  const leftW = () => (wide() ? Math.floor(width() * 0.52) : width())
  const rightW = () => (wide() ? width() - leftW() - 2 : width())

  const workChart = createMemo(() => {
    const r = report()
    if (!r) return null
    const series = r.byAgent.filter((s) => known(s[metric()])).map((s) => ({ values: s[metric()], color: agentColor(s.agent) }))
    const colW = Math.max(2, Math.min(5, Math.floor((leftW() - AXIS_W - 2) / DAYS)))
    return { ...stackedColumns(series, DAYS, 8, colW), colW }
  })

  /** A section: its title on the left, what it shows on the right, both on one line. */
  const Section = (p: { title: string; right?: string; children: any; width: number }) => (
    <box flexDirection="column" width={p.width} marginBottom={1}>
      <box flexDirection="row" width={p.width}>
        <text wrapMode="none" fg={C.dim}>{` ${p.title}`}</text>
        <box flexGrow={1} />
        <text wrapMode="none" fg={C.faint}>{p.right ?? ""}</text>
      </box>
      {p.children}
    </box>
  )

  /** A table's column names, faint, over its columns. */
  const Head = (p: { text: string }) => (
    <text wrapMode="none" fg={C.faint}>
      {p.text}
    </text>
  )

  const WorkOverTime = () => {
    const r = () => report()!
    const chart = () => workChart()!
    const tick = (i: number) => {
      const rows = chart().rows.length
      if (i === 0) return fmt(chart().max)
      if (i === rows / 2) return fmt(Math.round(chart().max / 2))
      return ""
    }
    const dayLabels = () => {
      // Day of month under each column; every other one when columns are narrow.
      let line = ""
      r().days.forEach((d, i) => {
        const label = i === r().days.length - 1 ? "now" : d.slice(8)
        const show = chart().colW >= 4 || i % 2 === 0 || i === r().days.length - 1
        line += (show ? label : "").padEnd(chart().colW).slice(0, chart().colW)
      })
      return line
    }
    // The legend as columns: name padded, total right-aligned, so totals line up across rows.
    const legend = () => {
      const items = r().byAgent.map((s) => ({ s, value: known(s[metric()]) ? fmt(sum(s[metric()])) : "unknown" }))
      const nameW = Math.max(...items.map((i) => i.s.label.length), 4)
      const numW = Math.max(...items.map((i) => i.value.length), 1)
      const itemW = 2 + nameW + 1 + numW + 3
      const perLine = Math.max(1, Math.floor((leftW() - AXIS_W) / itemW))
      const lines: (typeof items)[] = []
      for (let i = 0; i < items.length; i += perLine) lines.push(items.slice(i, i + perLine))
      return { lines, nameW, numW }
    }
    return (
      <Section title="WORK OVER TIME" right={`${metric()} per day · m switches `} width={leftW()}>
        <For each={chart().rows}>
          {(row, i) => (
            <text wrapMode="none">
              <span style={{ fg: C.faint }}>{right(tick(i()), AXIS_W - 2) + (tick(i()) ? " ┤" : " │")}</span>
              <For each={runs(row)}>{(c) => <span style={{ fg: c.fg }}>{c.ch}</span>}</For>
            </text>
          )}
        </For>
        <text wrapMode="none" fg={C.faint}>
          {right("0", AXIS_W - 2) + " └" + "─".repeat(chart().colW * DAYS - 1)}
        </text>
        <text wrapMode="none" fg={C.faint}>
          {" ".repeat(AXIS_W) + dayLabels()}
        </text>
        <For each={legend().lines}>
          {(line) => (
            <text wrapMode="none">
              <span>{" ".repeat(AXIS_W)}</span>
              <For each={line}>
                {(it) => (
                  <>
                    <span style={{ fg: agentColor(it.s.agent) }}>{"■ "}</span>
                    <span style={{ fg: C.dim }}>{fit(it.s.label, legend().nameW) + " "}</span>
                    <span style={{ fg: it.value === "unknown" ? C.faint : C.text }}>{right(it.value, legend().numW) + "   "}</span>
                  </>
                )}
              </For>
            </text>
          )}
        </For>
      </Section>
    )
  }

  const costText = (a: { costUSD: number | null; costSource: string }) =>
    a.costUSD === null ? "unknown" : `${a.costSource === "estimated" ? "~" : ""}$${a.costUSD.toFixed(2)}`

  const TokensAndCost = () => {
    const r = () => report()!
    const nameW = () => Math.min(20, Math.max(10, ...r().byAccount.map((a) => a.label.length)))
    const TOK_W = 7
    const COST_W = 9
    return (
      <Section title="TOKENS AND COST" right={`per account, last ${DAYS} days `} width={rightW()}>
        <Show when={r().byAccount.length} fallback={<text fg={C.dim}> No agent records in the last 14 days.</text>}>
          <Head text={` ${fit("account", nameW())} ${fit("per day", DAYS)}  ${right("tokens", TOK_W)}  ${right("cost", COST_W)}`} />
          <For each={r().byAccount}>
            {(a) => (
              <>
                <text wrapMode="none">
                  <span style={{ fg: agentColor(a.agent) }}>{` ${fit(a.label, nameW())} `}</span>
                  <For each={runs(sparkCells(a.tokens, agentColor(a.agent)))}>{(c) => <span style={{ fg: c.fg }}>{c.ch}</span>}</For>
                  <span style={{ fg: known(a.tokens) ? C.text : C.faint }}>{`  ${right(known(a.tokens) ? fmt(sum(a.tokens)) : "unknown", TOK_W)}`}</span>
                  <span style={{ fg: a.costUSD === null ? C.faint : C.text }}>{`  ${right(costText(a), COST_W)}`}</span>
                </text>
                {/* Plan limits under their account: the meter sits in the sparkline's column. */}
                <For each={limitRows(a.limits as any, DAYS)}>
                  {(l) => (
                    <text wrapMode="none">
                      <span style={{ fg: C.dim }}>{`   ${fit(l.name, nameW() - 2)} `}</span>
                      <Show when={l.bar} fallback={<span style={{ fg: C.faint }}>{"░".repeat(DAYS)}</span>}>
                        <span style={{ fg: l.bar!.color }}>{l.bar!.fill}</span>
                        <span style={{ fg: C.border }}>{l.bar!.track}</span>
                      </Show>
                      <span style={{ fg: C.text }}>{`  ${right(l.used, TOK_W + 2)}`}</span>
                      <span style={{ fg: C.faint }}>{`  ${l.reset}`}</span>
                    </text>
                  )}
                </For>
              </>
            )}
          </For>
        </Show>
      </Section>
    )
  }

  const Projects = () => {
    const r = () => report()!
    const list = () => r().byProject.slice(0, 8)
    const maxPrompts = () => Math.max(1, ...list().map((p) => sum(p.prompts)))
    const nameW = () => Math.min(18, Math.max(8, ...r().byProject.map((p) => p.label.length)))
    const BAR_W = 16
    const NUM_W = 7
    return (
      <Section title="PROJECTS" right={`last ${DAYS} days · running now `} width={leftW()}>
        <Show when={list().length} fallback={<text fg={C.dim}> No saved projects yet (Projects tab, n).</text>}>
          <Head text={` ${fit("project", nameW())} ${fit("", BAR_W)} ${right("prompts", NUM_W)} ${right("tokens", NUM_W)}  now`} />
          <For each={list()}>
            {(p) => {
              const n = sum(p.prompts)
              const fill = Math.round((n / maxPrompts()) * BAR_W)
              const live = [
                p.live.working ? { text: `${p.live.working} working`, fg: C.cyan } : null,
                p.live.attention ? { text: `${p.live.attention} need you`, fg: C.red } : null,
                p.live.waiting ? { text: `${p.live.waiting} waiting`, fg: C.yellow } : null,
              ].filter(Boolean) as { text: string; fg: string }[]
              return (
                <text wrapMode="none">
                  <span style={{ fg: C.text }}>{` ${fit(p.label, nameW())} `}</span>
                  <span style={{ fg: C.accent }}>{"█".repeat(fill)}</span>
                  <span style={{ fg: C.border }}>{"░".repeat(BAR_W - fill)}</span>
                  <span style={{ fg: C.text }}>{` ${right(String(n), NUM_W)}`}</span>
                  <span style={{ fg: C.dim }}>{` ${right(fmt(sum(p.tokens)), NUM_W)}  `}</span>
                  <Show when={live.length} fallback={<span style={{ fg: C.faint }}>-</span>}>
                    <For each={live}>{(l, i) => <span style={{ fg: l.fg }}>{(i() ? " · " : "") + l.text}</span>}</For>
                  </Show>
                </text>
              )
            }}
          </For>
        </Show>
      </Section>
    )
  }

  const Reviews = () => {
    const rows = (): { label: string; values: number[]; color: string }[] => {
      const r = report()!
      return [
        { label: "reviews asked", values: r.reviews.requested, color: C.purple },
        { label: "approved", values: r.reviews.approved, color: C.green },
        { label: "changes asked", values: r.reviews.changesRequested, color: C.yellow },
        { label: "merged", values: r.reviews.merges, color: C.accent },
        { label: "pull requests", values: r.reviews.prs, color: C.cyan },
      ]
    }
    return (
      <Section title="REVIEWS AND MERGES" right={`per day, last ${DAYS} days `} width={rightW()}>
        <For each={rows()}>
          {(row) => (
            <text wrapMode="none">
              <span style={{ fg: C.dim }}>{` ${fit(row.label, 14)} `}</span>
              <For each={runs(sparkCells(row.values, row.color))}>{(c) => <span style={{ fg: c.fg }}>{c.ch}</span>}</For>
              <span style={{ fg: sum(row.values) ? C.text : C.faint }}>{`  ${right(String(sum(row.values)), 5)}`}</span>
            </text>
          )}
        </For>
      </Section>
    )
  }

  return (
    <box flexDirection="column" width="100%" height="100%" backgroundColor={C.bg}>
      <HomeHeader tab="activity" right={loading() ? "reading the agents' records…" : report() ? `last ${DAYS} days` : ""} />
      <box flexGrow={1} flexDirection="column">
        <box flexDirection="column" alignItems="center" paddingTop={1}>
          <box flexDirection="column" width={width()}>
            <Show when={error()}>
              <text fg={C.red}>{` ${error()}`}</text>
            </Show>
            <Show when={report()} fallback={<text fg={C.dim}>{loading() ? " Reading the agents' records…" : ""}</text>}>
              <box flexDirection={wide() ? "row" : "column"} gap={2}>
                <WorkOverTime />
                <box flexDirection="column" width={rightW()}>
                  <TokensAndCost />
                  <Reviews />
                </box>
              </box>
              <Projects />
              <For each={report()!.notes}>{(n) => <text fg={C.faint}>{` ${n}`}</text>}</For>
            </Show>
          </box>
        </box>
      </box>
      <box height={1} flexDirection="row" backgroundColor={C.panelAlt} paddingLeft={1}>
        <text fg={C.dim}>m prompts/turns/tokens  g refresh  1 2 3 tabs  esc back  q quit</text>
      </box>
    </box>
  )
}
