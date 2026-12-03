/**
 * The Activity tab: what the agents did over the last two weeks.
 *   Totals             prompts, turns, tokens, cost and reviews in the window, and what runs now
 *   Work over time     prompts, finished turns or tokens per day, stacked by agent
 *   Accounts           per account: a daily sparkline, tokens, cost, and plan limits as meters
 *   Projects           which projects were busiest, and what runs in them now
 *   Reviews and merges reviews asked for, verdicts, merges and pull requests per day
 * Each section is a card; cards side by side share a height. Numbers that aren't known show as
 * unknown, never as zero, and every table keeps its columns: names padded, numbers right-aligned,
 * graphs on one baseline.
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
import { AGENT_COLOR, C, sessionCounts } from "./theme.ts"
import { HomeHeader, tabKey, type HomeTab } from "./home.tsx"
import { fit, limitRows, right, runs, sparkCells, type Cell } from "./meters.ts"
import { Card } from "./card.tsx"

const DAYS = 14
type Metric = "prompts" | "turns" | "tokens"
const METRICS: Metric[] = ["prompts", "turns", "tokens"]
const BLOCKS = [" ", "▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"]
/** Label column of the work chart, "  139 ┤": numbers right-aligned against the axis. */
const AXIS_W = 7
/** Number columns shared by the account and review tables. */
const TOK_W = 7
const COST_W = 10
/** Cards side by side from this width; below it they stack. */
const TWO_COLUMNS = 110
/** The right-hand cards' narrowest width, whatever the accounts are called: their titles fit. */
const RIGHT_MIN = 48
/** The review table: its label column, and the card around label, trend and count. */
const REVIEW_LABEL_W = 14
const REVIEWS_W = 4 + REVIEW_LABEL_W + 1 + DAYS + 1 + TOK_W

// One scanner for the process: going back to the tab only reads what the agents wrote since.
const scanner = new ActivityScanner()

const sum = (xs: (number | null)[]) => xs.reduce<number>((n, v) => n + (v ?? 0), 0)
const known = (xs: (number | null)[]) => xs.some((v) => v !== null)
const fmt = (n: number) => formatCount(n)
const agentColor = (agent: string | null) => AGENT_COLOR[agent ?? ""] ?? C.text
const money = (n: number) => `$${n.toFixed(2)}`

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

/** One total: its name in the border, the number large, what it's made of under it. */
function Tile(p: { label: string; value: string; color: string; sub: string; width: number }) {
  const inner = () => Math.max(1, p.width - 4)
  return (
    <box border borderStyle="rounded" borderColor={C.border} title={` ${p.label} `} titleColor={C.dim} width={p.width} height={4} flexDirection="column" paddingLeft={1} paddingRight={1}>
      <text wrapMode="none">
        <b>
          <span style={{ fg: p.color }}>{fit(p.value, inner())}</span>
        </b>
      </text>
      <text wrapMode="none" fg={C.faint}>
        {fit(p.sub, inner())}
      </text>
    </box>
  )
}

export function Activity(props: { client: ArcoClient; tab: HomeTab; onTab: (t: HomeTab) => void; onBack: () => void; onQuit: () => void }) {
  const dims = useTerminalDimensions()
  const width = () => Math.max(60, Math.min(160, dims().width - 4))
  const [report, setReport] = createSignal<ActivityReport | null>(null)
  const [now, setNow] = createSignal({ working: 0, waiting: 0, attention: 0, done: 0 })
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
      setNow(sessionCounts(sessions.filter((s) => !s.done)))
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
  const twoCols = () => width() >= TWO_COLUMNS
  /** Inside a card: less its border and padding. */
  const inner = (w: number) => w - 4
  /** The account table's name column: the longest name, 10 to 22 columns. */
  const accountNameW = () => Math.max(10, Math.min(22, Math.max(0, ...(report()?.byAccount.map((a) => a.label.length) ?? []))))
  /** What the right-hand cards need: the account table with its columns. */
  const rightNeed = () => Math.max(RIGHT_MIN, 4 + accountNameW() + DAYS + TOK_W + COST_W + 3)
  /** The widest day columns that still leave the right-hand cards room for their tables. */
  const colW = () => {
    const avail = twoCols() ? width() - 1 - rightNeed() : width()
    return Math.max(2, Math.min(6, Math.floor((avail - 4 - AXIS_W - 1) / DAYS)))
  }
  /** Two columns: the left card is as wide as its chart, the right one takes the rest. */
  const leftW = () => (twoCols() ? 4 + AXIS_W + colW() * DAYS + 1 : width())
  const rightW = () => (twoCols() ? width() - leftW() - 1 : width())
  /** One column: accounts and reviews side by side under the chart when both tables fit. */
  const pairBelow = () => !twoCols() && width() >= rightNeed() + 1 + REVIEWS_W
  const accountsW = () => (pairBelow() ? width() - 1 - REVIEWS_W : rightW())
  const reviewsW = () => (pairBelow() ? REVIEWS_W : rightW())
  const projectRows = () => Math.max(1, Math.min(6, report()?.byProject.length ?? 0))
  const legendLines = () => (report() ? legend().lines.length : 1)
  /** Rows of the account table: a header, each account and its plan limits. */
  const accountRows = () => {
    const r = report()
    if (!r?.byAccount.length) return 1
    return 1 + r.byAccount.reduce((n, a) => n + 1 + limitRows(a.limits as any, DAYS).length, 0)
  }
  /**
   * The chart's rows: as tall as the cards beside it (accounts over reviews), within what the
   * terminal leaves once the totals, projects and notes have their rows; 5 to 12 rows.
   */
  const chartH = () => {
    if (!twoCols()) return 8
    const beside = 2 + accountRows() + 2 + 5
    const budget = dims().height - (2 + 4 + 4 + legendLines() + 2 + 1 + projectRows() + (report()?.notes.length ?? 0) + 1)
    return Math.max(5, Math.min(12, beside - 4 - legendLines(), budget))
  }

  // ---- totals
  const totals = createMemo(() => {
    const r = report()
    if (!r) return null
    const last = r.days.length - 1
    const of = (m: Metric) => {
      const xs = r.byAgent.map((s) => s[m]).filter(known)
      return xs.length ? { total: xs.reduce((n, s) => n + sum(s), 0), today: xs.reduce((n, s) => n + (s[last] ?? 0), 0) } : null
    }
    const priced = r.byAccount.filter((a) => a.costUSD !== null)
    const unpriced = r.byAccount.length - priced.length
    const cost = priced.length ? priced.reduce((n, a) => n + a.costUSD!, 0) : null
    const estimated = priced.some((a) => a.costSource === "estimated")
    return {
      prompts: of("prompts"),
      turns: of("turns"),
      tokens: of("tokens"),
      // A total missing some accounts is a lower bound, and says so ("+").
      cost: cost === null ? null : `${estimated ? "~" : ""}${money(cost)}${unpriced ? "+" : ""}`,
      costSub: cost === null ? ["no agent reports it", "not reported"] : unpriced ? [`${unpriced} account${unpriced > 1 ? "s" : ""} unknown`, `${unpriced} unknown`] : [estimated ? "at API prices" : "as reported"],
      reviews: sum(r.reviews.requested),
    }
  })

  const Totals = () => {
    const t = () => totals()!
    const perRow = () => (width() >= 108 ? 6 : width() >= 66 ? 3 : 2)
    /** Equal tiles across the full width: the columns left over go one each to the first tiles. */
    const tileW = (i: number) => {
      const free = width() - (perRow() - 1)
      const base = Math.floor(free / perRow())
      return base + ((i % perRow()) < free - base * perRow() ? 1 : 0)
    }
    /** The first of some wordings, longest first, that fits tile i. */
    const fitting = (options: string[], i: number) => options.find((s) => s.length <= tileW(i) - 4) ?? options[options.length - 1]!
    const reviewsSub = () => {
      const r = report()!
      const a = sum(r.reviews.approved)
      const m = sum(r.reviews.merges)
      return fitting([`${a} approved · ${m} merged`, `${a} approved, ${m} merged`, `${a} approved`], 4)
    }
    const runningSub = () => {
      const { attention: a, waiting: w } = now()
      if (a && w) return [`${a} need you · ${w} waiting`, `${a} need you, ${w} waiting`, `${a} need you`]
      if (a) return [`${a} need you`]
      if (w) return [`${w} waiting`]
      return ["nothing waiting", "none waiting"]
    }
    const count = (x: { total: number; today: number } | null, f = (n: number) => String(n)) => ({ value: x ? f(x.total) : "unknown", sub: x ? `${f(x.today)} today` : "not recorded" })
    const tiles = () => [
      { label: "Prompts", color: t().prompts ? C.accent : C.faint, ...count(t().prompts) },
      { label: "Turns", color: t().turns ? C.green : C.faint, ...count(t().turns) },
      { label: "Tokens", color: t().tokens ? C.cyan : C.faint, ...count(t().tokens, fmt) },
      { label: "Cost", color: t().cost ? C.yellow : C.faint, value: t().cost ?? "unknown", sub: fitting(t().costSub, 3) },
      { label: "Reviews", color: t().reviews ? C.purple : C.dim, value: `${t().reviews} asked`, sub: reviewsSub() },
      {
        label: "Running now",
        color: now().attention ? C.red : now().working ? C.cyan : C.dim,
        value: now().working ? `${now().working} working` : "idle",
        sub: fitting(runningSub(), 5),
      },
    ]
    return (
      <box flexDirection="row" flexWrap="wrap" columnGap={1} width={width()}>
        <For each={tiles()}>{(x, i) => <Tile label={x.label} value={x.value} color={x.color} sub={x.sub} width={tileW(i())} />}</For>
      </box>
    )
  }

  // ---- work over time
  const workChart = createMemo(() => {
    const r = report()
    if (!r) return null
    const series = r.byAgent.filter((s) => known(s[metric()])).map((s) => ({ values: s[metric()], color: agentColor(s.agent) }))
    return { ...stackedColumns(series, DAYS, chartH(), colW()), colW: colW() }
  })

  /** The legend as columns: name padded, total right-aligned, so totals line up across rows. */
  const legend = createMemo(() => {
    const r = report()
    const items = (r?.byAgent ?? []).map((s) => ({ s, value: known(s[metric()]) ? fmt(sum(s[metric()])) : "unknown" }))
    const nameW = Math.max(4, ...items.map((i) => i.s.label.length))
    const numW = Math.max(1, ...items.map((i) => i.value.length))
    const itemW = 2 + nameW + 1 + numW + 3
    const perLine = Math.max(1, Math.floor((inner(leftW()) - AXIS_W) / itemW))
    const lines: (typeof items)[] = []
    for (let i = 0; i < items.length; i += perLine) lines.push(items.slice(i, i + perLine))
    return { lines: lines.length ? lines : [[]], nameW, numW }
  })

  const WorkOverTime = () => {
    const r = () => report()!
    const chart = () => workChart()!
    const tick = (i: number) => {
      const rows = chart().rows.length
      if (i === 0) return fmt(chart().max)
      if (i !== Math.floor(rows / 2)) return ""
      // The top of this row's band. Small counts get no middle mark: it would repeat the top or
      // the bottom, or need a fraction.
      return chart().max >= 4 ? fmt(Math.round((chart().max * (rows - i)) / rows)) : ""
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
    return (
      <Card title={`Work over time · ${metric()} per day`} hint="m prompts / turns / tokens" width={leftW()}>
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
        <text wrapMode="none" fg={C.dim}>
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
      </Card>
    )
  }

  // ---- accounts
  const costText = (a: { costUSD: number | null; costSource: string }) => (a.costUSD === null ? "unknown" : `${a.costSource === "estimated" ? "~" : ""}${money(a.costUSD)}`)

  const Accounts = () => {
    const r = () => report()!
    const nameW = () => Math.max(10, Math.min(accountNameW(), inner(accountsW()) - DAYS - TOK_W - COST_W - 3))
    // Spare room goes between the trend and the numbers, so the numbers end at the card's edge.
    const gap = () => " ".repeat(Math.max(0, inner(accountsW()) - nameW() - DAYS - TOK_W - COST_W - 3))
    return (
      <Card title="Accounts · tokens, cost and plan limits" width={accountsW()} grow>
        <Show when={r().byAccount.length} fallback={<text fg={C.dim}>No agent records in the last {DAYS} days.</text>}>
          <text wrapMode="none" fg={C.faint}>
            {`${fit("account", nameW())} ${fit("per day", DAYS)}${gap()} ${right("tokens", TOK_W)} ${right("cost", COST_W)}`}
          </text>
          <For each={r().byAccount}>
            {(a) => (
              <>
                <text wrapMode="none">
                  <span style={{ fg: agentColor(a.agent) }}>{`${fit(a.label, nameW())} `}</span>
                  <For each={runs(sparkCells(a.tokens, agentColor(a.agent)))}>{(c) => <span style={{ fg: c.fg }}>{c.ch}</span>}</For>
                  <span>{gap()}</span>
                  <span style={{ fg: known(a.tokens) ? C.text : C.faint }}>{` ${right(known(a.tokens) ? fmt(sum(a.tokens)) : "unknown", TOK_W)}`}</span>
                  <span style={{ fg: a.costUSD === null ? C.faint : C.text }}>{` ${right(costText(a), COST_W)}`}</span>
                </text>
                {/* Plan limits under their account, in the same columns: meter, share used, reset. */}
                <For each={limitRows(a.limits as any, DAYS)}>
                  {(l) => (
                    <text wrapMode="none">
                      <span style={{ fg: C.dim }}>{`  ${fit(l.name, nameW() - 2)} `}</span>
                      <Show when={l.bar} fallback={<span style={{ fg: C.border }}>{"░".repeat(DAYS)}</span>}>
                        <span style={{ fg: l.bar!.color }}>{l.bar!.fill}</span>
                        <span style={{ fg: C.border }}>{l.bar!.track}</span>
                      </Show>
                      <span>{gap()}</span>
                      <span style={{ fg: l.bar ? l.bar.color : C.faint }}>{` ${right(l.pct, TOK_W)}`}</span>
                      <span style={{ fg: C.faint }}>{` ${right(l.until, COST_W)}`}</span>
                    </text>
                  )}
                </For>
              </>
            )}
          </For>
        </Show>
      </Card>
    )
  }

  // ---- projects
  const Projects = () => {
    const r = () => report()!
    const list = () => r().byProject.slice(0, 6)
    const maxPrompts = () => Math.max(1, ...list().map((p) => sum(p.prompts)))
    const nameW = () => Math.min(18, Math.max(8, ...r().byProject.map((p) => p.label.length)))
    const NUM_W = 7
    const LIVE_W = 20
    const barW = () => Math.max(6, Math.min(48, inner(width()) - nameW() - 1 - (NUM_W + 1) * 2 - 2 - LIVE_W))
    return (
      <Card title={`Projects · last ${DAYS} days`} width={width()}>
        <Show when={list().length} fallback={<text fg={C.dim}>No saved projects yet: add one on the Projects tab (n).</text>}>
          <text wrapMode="none" fg={C.faint}>
            {`${fit("project", nameW())} ${fit("", barW())} ${right("prompts", NUM_W)} ${right("tokens", NUM_W)}  now`}
          </text>
          <For each={list()}>
            {(p) => {
              const n = sum(p.prompts)
              const fill = Math.round((n / maxPrompts()) * barW())
              const live = [
                p.live.working ? { text: `${p.live.working} working`, fg: C.cyan } : null,
                p.live.attention ? { text: `${p.live.attention} need you`, fg: C.red } : null,
                p.live.waiting ? { text: `${p.live.waiting} waiting`, fg: C.yellow } : null,
              ].filter(Boolean) as { text: string; fg: string }[]
              return (
                <text wrapMode="none">
                  <span style={{ fg: C.text }}>{`${fit(p.label, nameW())} `}</span>
                  <span style={{ fg: C.accent }}>{"█".repeat(fill)}</span>
                  <span style={{ fg: C.border }}>{"░".repeat(barW() - fill)}</span>
                  <span style={{ fg: C.text }}>{` ${right(String(n), NUM_W)}`}</span>
                  <span style={{ fg: C.dim }}>{` ${right(fmt(sum(p.tokens)), NUM_W)}  `}</span>
                  <Show when={live.length} fallback={<span style={{ fg: C.faint }}>idle</span>}>
                    <For each={live}>{(l, i) => <span style={{ fg: l.fg }}>{(i() ? " · " : "") + l.text}</span>}</For>
                  </Show>
                </text>
              )
            }}
          </For>
        </Show>
      </Card>
    )
  }

  // ---- reviews
  const Reviews = () => {
    // The count ends at the card's edge, under the accounts' cost.
    const gap = () => " ".repeat(Math.max(0, inner(reviewsW()) - REVIEW_LABEL_W - DAYS - TOK_W - 2))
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
      <Card title="Reviews and merges · per day" width={reviewsW()}>
        <For each={rows()}>
          {(row) => (
            <text wrapMode="none">
              <span style={{ fg: C.dim }}>{`${fit(row.label, REVIEW_LABEL_W)} `}</span>
              <For each={runs(sparkCells(row.values, row.color))}>{(c) => <span style={{ fg: c.fg }}>{c.ch}</span>}</For>
              <span>{gap()}</span>
              <span style={{ fg: sum(row.values) ? C.text : C.faint }}>{` ${right(String(sum(row.values)), TOK_W)}`}</span>
            </text>
          )}
        </For>
      </Card>
    )
  }

  const Body = () => (
    <box flexDirection="column" width={width()}>
      <Totals />
      <Show
        when={twoCols()}
        fallback={
          <>
            <WorkOverTime />
            <Show
              when={pairBelow()}
              fallback={
                <>
                  <Accounts />
                  <Reviews />
                </>
              }
            >
              <box flexDirection="row" columnGap={1} width={width()}>
                <Accounts />
                <Reviews />
              </box>
            </Show>
            <Projects />
          </>
        }
      >
        {/* The chart beside accounts over reviews (the two sides share a height), projects below. */}
        <box flexDirection="row" columnGap={1} width={width()}>
          <WorkOverTime />
          <box flexDirection="column" width={rightW()}>
            <Accounts />
            <Reviews />
          </box>
        </box>
        <Projects />
      </Show>
      <For each={report()!.notes}>
        {(n) => (
          <text wrapMode="none" fg={C.faint}>
            {` · ${n}`}
          </text>
        )}
      </For>
    </box>
  )

  return (
    <box flexDirection="column" width="100%" height="100%" backgroundColor={C.bg}>
      <HomeHeader tab="activity" right={loading() ? "reading the agents' records…" : report() ? `last ${DAYS} days` : ""} />
      <scrollbox flexGrow={1}>
        <box flexDirection="column" alignItems="center" paddingTop={1}>
          <Show when={error()}>
            <text fg={C.red}>{` ${error()}`}</text>
          </Show>
          <Show when={report()} fallback={<text fg={C.dim}>{loading() ? "Reading the agents' records…" : ""}</text>}>
            <Body />
          </Show>
        </box>
      </scrollbox>
      <box height={1} flexDirection="row" backgroundColor={C.panelAlt} paddingLeft={1}>
        <text fg={C.dim}>{"m prompts/turns/tokens  g refresh  1 2 3 tabs  esc back  q quit"}</text>
      </box>
    </box>
  )
}
