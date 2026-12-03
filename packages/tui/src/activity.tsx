/**
 * The Activity tab: what the agents did over the last two weeks, as graphs.
 *   Work over time     prompts, finished turns or tokens per day, stacked by agent
 *   Tokens and cost    per account: a daily sparkline, totals, cost and plan limits
 *   Projects           which projects were busiest, and what runs in them now
 *   Reviews and merges reviews asked for, verdicts, merges and pull requests per day
 * Numbers that aren't known show as unknown, never as zero.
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
  type ActivitySeries,
  type ArcoClient,
  type ProjectView,
  type SessionInfo,
} from "@arco/core"
import { AGENT_COLOR, C } from "./theme.ts"
import { HomeHeader, tabKey, type HomeTab } from "./home.tsx"

const DAYS = 14
type Metric = "prompts" | "turns" | "tokens"
const METRICS: Metric[] = ["prompts", "turns", "tokens"]
const BLOCKS = [" ", "▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"]

// One scanner for the process: going back to the tab only reads what the agents wrote since.
const scanner = new ActivityScanner()

const sum = (xs: (number | null)[]) => xs.reduce<number>((n, v) => n + (v ?? 0), 0)
const known = (xs: (number | null)[]) => xs.some((v) => v !== null)
const fmt = (n: number) => formatCount(n)

/** ▁▂▃▅█ per day: · for none, ? for a day that isn't known. */
export function sparkline(values: (number | null)[], max = Math.max(1, ...values.map((v) => v ?? 0))): string {
  return values.map((v) => (v === null ? "?" : v <= 0 ? "·" : BLOCKS[Math.max(1, Math.round((v / max) * 8))]!)).join("")
}

interface Cell {
  ch: string
  fg: string
}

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
      const mid = lo + Math.min(covered, 8) / 2
      const span = spans.find((sp) => mid >= sp.from && mid < sp.to) ?? spans[spans.length - 1]
      const ch = covered >= 8 ? "█" : BLOCKS[covered]!
      const cell = { ch: covered ? ch : " ", fg: span?.color ?? C.faint }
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
    const series = r.byAgent.filter((s) => known(s[metric()])).map((s) => ({ values: s[metric()], color: AGENT_COLOR[s.agent ?? ""] ?? C.text }))
    const colW = Math.max(2, Math.min(5, Math.floor((leftW() - 8) / DAYS)))
    return { ...stackedColumns(series, DAYS, 8, colW), colW }
  })

  const Section = (p: { title: string; right?: string; children: any; width: number }) => (
    <box flexDirection="column" width={p.width} marginBottom={1}>
      <text>
        <span style={{ fg: C.faint }}>{` ${p.title}`}</span>
        <span style={{ fg: C.faint }}>{p.right ? `  ${p.right}` : ""}</span>
      </text>
      {p.children}
    </box>
  )

  const WorkOverTime = () => {
    const r = () => report()!
    const chart = () => workChart()!
    const axisW = 6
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
    return (
      <Section title="WORK OVER TIME" right={`${metric()} per day · m switches`} width={leftW()}>
        <For each={chart().rows}>
          {(row, i) => (
            <text>
              <span style={{ fg: C.faint }}>{(i() === 0 ? fmt(chart().max) : i() === chart().rows.length - 1 ? "0" : "").padStart(axisW - 1) + " "}</span>
              <For each={row}>{(c) => <span style={{ fg: c.fg }}>{c.ch}</span>}</For>
            </text>
          )}
        </For>
        <text fg={C.faint}>{" ".repeat(axisW) + dayLabels()}</text>
        <text>
          <span>{" ".repeat(axisW)}</span>
          <For each={r().byAgent}>
            {(s) => (
              <>
                <span style={{ fg: AGENT_COLOR[s.agent ?? ""] ?? C.text }}>{"■ "}</span>
                <span style={{ fg: C.dim }}>{`${s.label} ${known(s[metric()]) ? fmt(sum(s[metric()])) : "unknown"}   `}</span>
              </>
            )}
          </For>
        </text>
      </Section>
    )
  }

  const limitsText = (limits: any[] | null) =>
    limits?.length ? limits.map((l) => `${l.name} ${Math.round(l.usedPercent)}%`).join(" · ") : ""

  const TokensAndCost = () => {
    const r = () => report()!
    const nameW = () => Math.min(18, Math.max(10, ...r().byAccount.map((a) => a.label.length)))
    return (
      <Section title="TOKENS AND COST" right="per account, last 14 days" width={rightW()}>
        <Show when={r().byAccount.length} fallback={<text fg={C.dim}> No agent records in the last 14 days.</text>}>
          <For each={r().byAccount}>
            {(a) => (
              <text>
                <span style={{ fg: AGENT_COLOR[a.agent ?? ""] ?? C.text }}>{` ${a.label.slice(0, nameW()).padEnd(nameW())} `}</span>
                <span style={{ fg: AGENT_COLOR[a.agent ?? ""] ?? C.text }}>{sparkline(a.tokens)}</span>
                <span style={{ fg: C.text }}>{`  ${fmt(sum(a.tokens)).padStart(6)} tok`}</span>
                <span style={{ fg: a.costUSD === null ? C.faint : C.text }}>{a.costUSD === null ? "  cost unknown" : `  $${a.costUSD.toFixed(2)}`}</span>
                <span style={{ fg: C.faint }}>{a.costUSD === null ? "" : ` ${a.costSource}`}</span>
                <span style={{ fg: C.yellow }}>{limitsText(a.limits as any) ? `  ${limitsText(a.limits as any)}` : ""}</span>
              </text>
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
    const barW = 16
    return (
      <Section title="PROJECTS" right="prompts in 14 days · running now" width={leftW()}>
        <Show when={list().length} fallback={<text fg={C.dim}> No saved projects yet (Projects tab, n).</text>}>
          <For each={list()}>
            {(p) => {
              const n = sum(p.prompts)
              const fill = Math.round((n / maxPrompts()) * barW)
              return (
                <text>
                  <span style={{ fg: C.text }}>{` ${p.label.slice(0, nameW()).padEnd(nameW())} `}</span>
                  <span style={{ fg: C.accent }}>{"█".repeat(fill)}</span>
                  <span style={{ fg: C.faint }}>{"░".repeat(barW - fill)}</span>
                  <span style={{ fg: C.dim }}>{` ${String(n).padStart(4)} · ${fmt(sum(p.tokens))} tok `}</span>
                  <span style={{ fg: C.cyan }}>{p.live.working ? ` ${p.live.working} working` : ""}</span>
                  <span style={{ fg: C.red }}>{p.live.attention ? ` ${p.live.attention} need you` : ""}</span>
                  <span style={{ fg: C.yellow }}>{p.live.waiting ? ` ${p.live.waiting} waiting` : ""}</span>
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
      <Section title="REVIEWS AND MERGES" right="per day" width={rightW()}>
        <For each={rows()}>
          {(row) => (
            <text>
              <span style={{ fg: C.dim }}>{` ${row.label.padEnd(14)} `}</span>
              <span style={{ fg: row.color }}>{sparkline(row.values)}</span>
              <span style={{ fg: C.text }}>{`  ${sum(row.values)}`}</span>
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
