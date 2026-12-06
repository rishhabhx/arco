/**
 * The Activity tab: what the agents did over the last 7, 14 or 30 days (r), in three views (← →):
 *   Overview             totals; a calendar of every day in the agents' records (a year at most)
 *                        with active days, streaks and the most used model beside it; work over
 *                        time as a line chart per agent (m: prompts, turns or tokens)
 *   Accounts and models  pick a provider (↑↓), then its accounts with cost and plan limits, its
 *                        tokens per day by model, and each model's input, output and cache
 *   Projects             every project: its days, its share of the work, what runs in it now;
 *                        reviews and merges per day
 * Each section is a card. Numbers that aren't known show as unknown, never as zero, and every
 * table keeps its columns: names padded, numbers right-aligned.
 */
import type { KeyEvent } from "@opentui/core"
import { useKeyboard, useTerminalDimensions } from "@opentui/solid"
import { createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js"
import path from "node:path"
import {
  ACTIVITY_HISTORY_FILE,
  ActivityScanner,
  buildActivity,
  buildHistory,
  lastDays,
  loadCarried,
  paths,
  watchRoots,
  type AccountInfo,
  type ActivityEvent,
  type ActivityHistory,
  type ActivityReport,
  type ArcoClient,
  type ModelUsage,
  type ProjectView,
  type SessionInfo,
} from "@arco/core"
import { AGENT_COLOR, C, sessionCounts } from "./theme.ts"
import { HomeHeader, TAB_KEYS, tabKey, type HomeTab } from "./home.tsx"
import {
  axisLabels,
  calendar,
  compact,
  dayLabels,
  fit,
  HEAT,
  heatLevels,
  limitRows,
  lineChart,
  modelName,
  right,
  runs,
  shortDate,
  sparkCells,
  wrapWords,
  fitHints,
  type Cell,
} from "./meters.ts"
import { Card } from "./card.tsx"
import type { IconName } from "./icons.ts"

type Metric = "prompts" | "turns" | "tokens"
const METRICS: Metric[] = ["prompts", "turns", "tokens"]
const RANGES = [7, 14, 30]
type View = "overview" | "accounts" | "projects"
const VIEWS: { id: View; label: string }[] = [
  { id: "overview", label: "Overview" },
  { id: "accounts", label: "Accounts and models" },
  { id: "projects", label: "Projects" },
]
/** Agents in the order the provider chooser lists them. */
const PROVIDERS = ["claude", "codex", "antigravity", "opencode", "grok", "fx"]
/** Model lines and dots, by rank: distinct from each other and from the background. */
const MODEL_COLORS = [C.accent, C.green, C.yellow, C.purple, C.cyan, "#f0883e", "#db61a2", C.red]
/** The chart's label column: "  139 ┤". */
const AXIS_W = 6
/** Number columns shared by the tables. */
const TOK_W = 7
const COST_W = 10
const REVIEW_LABEL_W = 14
/** The narrowest a model's block in the model grid gets. */
const MODEL_MIN_W = 34
/** How far back the calendar of days reads the agents' records: 53 weeks. */
const HISTORY_DAYS = 371
/** The calendar: weekday names on the left, at least a quarter of weeks, the stats beside it. */
const WEEKDAYS = ["    ", "Mon ", "    ", "Wed ", "    ", "Fri ", "    "]
const WEEKDAY_W = 4
const MIN_WEEKS = 13
const STATS_LABEL_W = 16
const STATS_W = 46
const STATS_GAP = 6

// One scanner for the process: going back to the tab only reads what the agents wrote since. What it
// reads is kept in arco's home, so work stays in the history after an agent deletes its record.
const scanner = new ActivityScanner({ historyFile: path.join(paths.home, ACTIVITY_HISTORY_FILE) })

const sum = (xs: (number | null)[]) => xs.reduce<number>((n, v) => n + (v ?? 0), 0)
const known = (xs: (number | null)[]) => xs.some((v) => v !== null)
const agentColor = (agent: string | null) => AGENT_COLOR[agent ?? ""] ?? C.text
const money = (n: number) => `$${n.toFixed(2)}`
/** Inside a card: less its border and padding. */
const inner = (w: number) => w - 4

/** One total: its name in the border, the number large, what it's made of under it. */
function Tile(p: { label: string; value: string; color: string; sub: string; width: number }) {
  const w = () => Math.max(1, p.width - 4)
  return (
    <box
      border
      borderStyle="rounded"
      borderColor={C.border}
      title={` ${p.label} `}
      titleColor={C.dim}
      width={p.width}
      height={4}
      flexDirection="column"
      paddingLeft={1}
      paddingRight={1}
    >
      <text wrapMode="none">
        <b>
          <span style={{ fg: p.color }}>{fit(p.value, w())}</span>
        </b>
      </text>
      <text wrapMode="none" fg={C.faint}>
        {fit(p.sub, w())}
      </text>
    </box>
  )
}

/** Tiles to a row: as many as the width takes, spread evenly over the rows (four are two and two, not three and one). */
function tilesPerRow(n: number, width: number): number {
  const most = Math.min(n, width >= 108 ? 6 : width >= 66 ? 3 : 2)
  return Math.max(1, Math.ceil(n / Math.ceil(n / Math.max(1, most))))
}

/** Tiles across the full width, the leftover columns one each to the first tiles. */
function Tiles(p: { width: number; tiles: { label: string; value: string; color: string; sub: string | string[] }[] }) {
  const perRow = () => tilesPerRow(p.tiles.length, p.width)
  const tileW = (i: number) => {
    const free = p.width - (perRow() - 1)
    const base = Math.floor(free / perRow())
    return base + (i % perRow() < free - base * perRow() ? 1 : 0)
  }
  /** The first wording, longest first, that fits its tile. */
  const sub = (s: string | string[], i: number) =>
    typeof s === "string" ? s : (s.find((x) => x.length <= tileW(i) - 4) ?? s[s.length - 1]!)
  return (
    <box flexDirection="row" flexWrap="wrap" columnGap={1} width={p.width}>
      <For each={p.tiles}>
        {(x, i) => <Tile label={x.label} value={x.value} color={x.color} sub={sub(x.sub, i())} width={tileW(i())} />}
      </For>
    </box>
  )
}

interface LineSeries {
  label: string
  values: (number | null)[]
  color: string
  /** What the legend says beside the name: its total, a share, or "unknown". */
  note: string
}

/** The columns a line card's plot gets, after the value axis. */
const plotWidth = (cardW: number) => inner(cardW) - AXIS_W - 2

/** A chart's legend as columns: name padded, note right-aligned, as many to a line as fit. */
function legendLayout(series: LineSeries[], plotW: number) {
  const nameW = Math.max(4, ...series.map((s) => s.label.length))
  const noteW = Math.max(1, ...series.map((s) => s.note.length))
  const itemW = 2 + nameW + 1 + noteW + 3
  const perLine = Math.max(1, Math.floor((plotW + 3) / itemW))
  const lines: LineSeries[][] = []
  for (let i = 0; i < series.length; i += perLine) lines.push(series.slice(i, i + perLine))
  return { lines, nameW, noteW }
}

/** The rows a line card takes besides its plot: the borders, the dates and the legend. */
const lineCardChrome = (cardW: number, series: LineSeries[]) => 3 + legendLayout(series, plotWidth(cardW)).lines.length

/** A line chart in a card: values up the left, dates under it, a legend of every series. */
function LineCard(p: {
  title: string
  icon?: IconName
  hint?: string
  width: number
  height: number
  days: string[]
  series: LineSeries[]
  empty: string
}) {
  const drawn = () => p.series.filter((s) => known(s.values))
  const plotW = () => plotWidth(p.width)
  const step = () => Math.max(1, Math.floor(plotW() / Math.max(1, p.days.length)))
  const chart = createMemo(() => lineChart(drawn(), step(), p.height))
  const labels = createMemo(() => axisLabels(chart().max, p.height))
  const legend = createMemo(() => legendLayout(p.series, plotW()))
  return (
    <Card title={p.title} icon={p.icon} hint={p.hint} width={p.width}>
      <Show when={drawn().length} fallback={<text fg={C.dim}>{p.empty}</text>}>
        <For each={chart().rows}>
          {(row, i) => (
            <text wrapMode="none">
              <span style={{ fg: C.faint }}>{right(labels()[i()]!, AXIS_W) + (labels()[i()] ? " ┤" : " │")}</span>
              <For each={runs(row)}>{(c) => <span style={{ fg: c.fg }}>{c.ch}</span>}</For>
            </text>
          )}
        </For>
        <text wrapMode="none" fg={C.dim}>
          {" ".repeat(AXIS_W + 2) + dayLabels(p.days, step())}
        </text>
      </Show>
      <For each={legend().lines}>
        {(line) => (
          <text wrapMode="none">
            <span>{" ".repeat(AXIS_W + 2)}</span>
            <For each={line}>
              {(s) => (
                <>
                  <span style={{ fg: known(s.values) ? s.color : C.faint }}>{"● "}</span>
                  <span style={{ fg: C.dim }}>{fit(s.label, legend().nameW) + " "}</span>
                  <span style={{ fg: s.note === "unknown" ? C.faint : C.text }}>
                    {right(s.note, legend().noteW) + "   "}
                  </span>
                </>
              )}
            </For>
          </text>
        )}
      </For>
    </Card>
  )
}

export function Activity(props: {
  client: ArcoClient
  tab: HomeTab
  onTab: (t: HomeTab) => void
  onBack: () => void
  onQuit: () => void
}) {
  const dims = useTerminalDimensions()
  const width = () => Math.max(60, Math.min(160, dims().width - 4))
  const [report, setReport] = createSignal<ActivityReport | null>(null)
  const [history, setHistory] = createSignal<ActivityHistory | null>(null)
  const [now, setNow] = createSignal({ working: 0, waiting: 0, attention: 0, done: 0 })
  const [error, setError] = createSignal<string | null>(null)
  const [metric, setMetric] = createSignal<Metric>("prompts")
  const [days, setDays] = createSignal(14)
  const [view, setView] = createSignal<View>("overview")
  const [provider, setProvider] = createSignal("all")
  const [loading, setLoading] = createSignal(true)

  let loads = 0
  const load = async () => {
    const n = days()
    const mine = ++loads
    try {
      const since = new Date(lastDays(n)[0]! + "T00:00:00").getTime()
      const [sessions, projects, accounts, events] = (await Promise.all([
        props.client.request("session.list"),
        props.client.request("project.list").catch(() => []),
        props.client.request("account.list"),
        props.client.request("activity.events", { since }).catch(() => []),
      ])) as [SessionInfo[], ProjectView[], AccountInfo[], ActivityEvent[]]
      // A year of records for the calendar; the range's graphs take their days from the same read.
      // Turns carried to another account by a switch count once, for the account that did them.
      const records = await scanner.scan(
        watchRoots({ listAccounts: () => accounts }),
        Math.max(n, HISTORY_DAYS),
        Date.now(),
        loadCarried(),
      )
      // A newer load (the range changed meanwhile) wins.
      if (mine !== loads) return
      setReport(buildActivity({ days: n, records, sessions, events, projects, accounts }))
      setHistory(buildHistory({ records, days: HISTORY_DAYS }))
      setNow(sessionCounts(sessions.filter((s) => !s.done)))
      setError(null)
    } catch (e: any) {
      if (mine === loads) setError(e?.message ?? String(e))
    } finally {
      if (mine === loads) setLoading(false)
    }
  }
  onMount(() => void load())
  const timer = setInterval(() => void load(), 15_000)
  onCleanup(() => clearInterval(timer))

  /** Providers with anything in the window, in a fixed order, after "all". */
  const providers = createMemo(() => {
    const r = report()
    const seen = new Set<string>([
      ...(r?.byAgent ?? []).map((s) => s.agent ?? ""),
      ...(r?.byAccount ?? []).map((a) => a.agent ?? ""),
      ...(r?.byModel ?? []).map((m) => m.agent),
    ])
    return ["all", ...PROVIDERS.filter((p) => seen.has(p))]
  })
  const step = <T,>(list: T[], at: T, by: number) => list[(list.indexOf(at) + by + list.length) % list.length]!

  useKeyboard((key: KeyEvent) => {
    if (props.tab !== "activity") return
    key.stopPropagation()
    key.preventDefault()
    if (key.ctrl && key.name === "c") return props.onQuit()
    if (tabKey(key, props.tab, props.onTab)) return
    const views = VIEWS.map((v) => v.id)
    if (key.name === "right") return setView((v) => step(views, v, 1))
    if (key.name === "left") return setView((v) => step(views, v, -1))
    if (view() === "accounts" && (key.name === "down" || key.name === "up"))
      return setProvider((p) => step(providers(), providers().includes(p) ? p : "all", key.name === "down" ? 1 : -1))
    if (key.name === "m") return setMetric((m) => step(METRICS, m, 1))
    if (key.name === "r") {
      setDays((d) => step(RANGES, d, 1))
      setLoading(true)
      return void load()
    }
    if (key.name === "g") {
      setLoading(true)
      return void load()
    }
    if (key.name === "escape") return props.onBack()
    if (key.name === "q") return props.onQuit()
  })

  // ---- totals
  const totals = createMemo(() => {
    const r = report()
    if (!r) return null
    const last = r.days.length - 1
    const of = (m: Metric) => {
      const xs = r.byAgent.map((s) => s[m]).filter(known)
      return xs.length
        ? { total: xs.reduce((n, s) => n + sum(s), 0), today: xs.reduce((n, s) => n + (s[last] ?? 0), 0) }
        : null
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
      costSub:
        cost === null
          ? ["no agent reports it", "not reported"]
          : unpriced
            ? [`${unpriced} account${unpriced > 1 ? "s" : ""} unknown`, `${unpriced} unknown`]
            : [estimated ? "at API prices" : "as reported"],
    }
  })
  const count = (x: { total: number; today: number } | null, f = (n: number) => String(n)) => ({
    value: x ? f(x.total) : "unknown",
    sub: x ? `${f(x.today)} today` : "not recorded",
  })

  const OverviewTiles = () => {
    const t = () => totals()!
    const reviewsSub = () => {
      const r = report()!
      const a = sum(r.reviews.approved)
      const m = sum(r.reviews.merges)
      return [`${a} approved · ${m} merged`, `${a} approved, ${m} merged`, `${a} approved`]
    }
    const runningSub = () => {
      const { attention: a, waiting: w } = now()
      if (a && w) return [`${a} need you · ${w} waiting`, `${a} need you, ${w} waiting`, `${a} need you`]
      if (a) return [`${a} need you`]
      if (w) return [`${w} waiting`]
      return ["nothing waiting", "none waiting"]
    }
    const asked = () => sum(report()!.reviews.requested)
    return (
      <Tiles
        width={width()}
        tiles={[
          { label: "Prompts", color: t().prompts ? C.accent : C.faint, ...count(t().prompts) },
          { label: "Turns", color: t().turns ? C.green : C.faint, ...count(t().turns) },
          { label: "Tokens", color: t().tokens ? C.cyan : C.faint, ...count(t().tokens, compact) },
          { label: "Cost", color: t().cost ? C.yellow : C.faint, value: t().cost ?? "unknown", sub: t().costSub },
          { label: "Reviews", color: asked() ? C.purple : C.dim, value: `${asked()} asked`, sub: reviewsSub() },
          {
            label: "Running now",
            color: now().attention ? C.red : now().working ? C.cyan : C.dim,
            value: now().working ? `${now().working} working` : "idle",
            sub: runningSub(),
          },
        ]}
      />
    )
  }

  // ---- overview
  const tileRows = (n: number) => Math.ceil(n / tilesPerRow(n, width()))
  /** Rows above the cards: the header, the views and the space around them. */
  const TOP_ROWS = 4
  /** The notes under the cards, wrapped to the width, each line after a note's first indented under it. */
  const noteLines = () =>
    (report()?.notes ?? []).flatMap((n) => wrapWords(n, width() - 3).map((l, i) => (i ? "   " : " · ") + l))
  // The busiest agent first: its line lies on top and it leads the legend; unknown ones last.
  const agentSeries = (): LineSeries[] =>
    [...report()!.byAgent]
      .sort((a, b) => Number(known(b[metric()])) - Number(known(a[metric()])) || sum(b[metric()]) - sum(a[metric()]))
      .map((s) => ({
        label: s.label,
        values: s[metric()],
        color: agentColor(s.agent),
        note: known(s[metric()]) ? compact(sum(s[metric()])) : "unknown",
      }))
  /** The chart's rows: what the terminal leaves once everything else on the view has its rows; 6 to 16. */
  const overviewChartH = () => {
    const r = report()
    if (!r) return 6
    const fixed =
      TOP_ROWS + 4 * tileRows(6) + calendarRows() + lineCardChrome(width(), agentSeries()) + noteLines().length + 1
    return Math.max(6, Math.min(16, dims().height - fixed))
  }

  // ---- the calendar of days
  /**
   * How the calendar lies: from the week of the first day in the records (a quarter at least, a
   * year at most, as many weeks as fit), two columns to a week when they fit, the stats beside it
   * when they fit, under it otherwise. Days before the records start are unknown: left blank.
   */
  const heat = createMemo(() => {
    const h = history()
    if (!h?.first) return null
    const w = inner(width())
    const firstAt = h.days.indexOf(h.first)
    const weekday = new Date(h.days[h.days.length - 1]! + "T12:00:00").getDay()
    const back = h.days.length - 1 - firstAt
    const need = back <= weekday ? 1 : Math.ceil((back - weekday) / 7) + 1
    const beside = w - WEEKDAY_W - STATS_GAP - STATS_W >= MIN_WEEKS
    const room = beside ? w - WEEKDAY_W - STATS_GAP - STATS_W : w - WEEKDAY_W
    const weeks = Math.max(1, Math.min(room, Math.floor(HISTORY_DAYS / 7), Math.max(MIN_WEEKS, need)))
    const cellW = weeks * 2 <= room ? 2 : 1
    const values = h[metric()].map((v, i) => (i < firstAt ? null : v))
    return {
      beside,
      weeks,
      cellW,
      firstAt,
      clipped: need > weeks,
      cal: calendar(h.days, weeks, cellW),
      levels: heatLevels(values),
    }
  })
  /** The stats over every day in the records, label and value. */
  const calendarStats = (): [string, string][] => {
    const h = history()!
    const values = h[metric()]
    let best = -1
    values.forEach((v, i) => {
      if (v > 0 && (best < 0 || v > values[best]!)) best = i
    })
    const modelTokens = h.byModel.reduce((n, m) => n + sum(m.tokens), 0)
    const top = h.byModel[0]
    const kind = (k: "input" | "output" | "cacheRead" | "cacheWrite") => {
      const told = h.byModel.filter((m) => m[k] !== null)
      if (!told.length) return "unknown"
      return compact(told.reduce((n, m) => n + m[k]!, 0)) + (told.length < h.byModel.length ? "+" : "")
    }
    const dayCount = (n: number) => `${n} ${n === 1 ? "day" : "days"}`
    const firstAt = h.first ? h.days.indexOf(h.first) : h.days.length
    return [
      ["Active days", `${h.activeDays} of ${h.days.length - firstAt}`],
      ["Longest streak", dayCount(h.longestStreak)],
      ["Current streak", dayCount(h.currentStreak)],
      ["Busiest day", best < 0 ? "none" : `${shortDate(h.days[best]!)} · ${compact(values[best]!)} ${metric()}`],
      [
        "Most used model",
        top
          ? `${modelName(top.model)} · ${modelTokens ? Math.round((sum(top.tokens) / modelTokens) * 100) : 0}% of tokens`
          : "none recorded",
      ],
      ["Conversations", String(h.conversations)],
      ["Tokens", `${compact(sum(h.tokens))} · in ${kind("input")} · out ${kind("output")}`],
      ["Cache", `${kind("cacheRead")} read · ${kind("cacheWrite")} write`],
    ]
  }
  /** The calendar card's rows: borders, months, seven days, the legend, and the stats when they sit under it. */
  const calendarRows = () => (!history() ? 0 : !heat() ? 3 : 2 + 9 + (heat()!.beside ? 0 : 1 + calendarStats().length))
  const heatRow = (r: number): Cell[] => {
    const h = heat()!
    return h.cal.cells[r]!.flatMap((i) => {
      const level = i === null ? null : h.levels[i]!
      const cell = { ch: level === null ? " " : HEAT[level]!, fg: level ? C.accent : C.faint }
      return h.cellW === 2 ? [cell, { ch: " ", fg: cell.fg }] : [cell]
    })
  }
  const Calendar = () => {
    const title = () => {
      const h = heat()
      const since = !h ? "the last year" : h.clipped ? `last ${h.weeks} weeks` : `since ${shortDate(history()!.first!)}`
      return `Activity · ${metric()} per day · ${since}`
    }
    return (
      <Card title={title()} icon="calendar" width={width()}>
        <Show when={heat()} fallback={<text fg={C.dim}>No agent records in the last year.</text>}>
          <box flexDirection={heat()!.beside ? "row" : "column"}>
            <box flexDirection="column" flexShrink={0}>
              <text wrapMode="none" fg={C.dim}>
                {" ".repeat(WEEKDAY_W) + heat()!.cal.months}
              </text>
              <For each={WEEKDAYS}>
                {(name, r) => (
                  <text wrapMode="none">
                    <span style={{ fg: C.faint }}>{name}</span>
                    <For each={runs(heatRow(r()))}>{(c) => <span style={{ fg: c.fg }}>{c.ch}</span>}</For>
                  </text>
                )}
              </For>
              <text wrapMode="none">
                <span style={{ fg: C.faint }}>{" ".repeat(WEEKDAY_W) + "Less "}</span>
                <span style={{ fg: C.accent }}>{HEAT.slice(1).join(" ")}</span>
                <span style={{ fg: C.faint }}>{" More"}</span>
              </text>
            </box>
            <box flexDirection="column" flexShrink={0} marginLeft={heat()!.beside ? STATS_GAP : 0} marginTop={1}>
              <For each={calendarStats()}>
                {([label, value]) => (
                  <text wrapMode="none">
                    <span style={{ fg: C.dim }}>{fit(label, STATS_LABEL_W)}</span>
                    <span style={{ fg: C.text }}>{fit(value, STATS_W - STATS_LABEL_W)}</span>
                  </text>
                )}
              </For>
            </box>
          </box>
        </Show>
      </Card>
    )
  }
  const WorkOverTime = () => {
    return (
      <LineCard
        title={`Work over time · ${metric()} per day`}
        icon="activity"
        hint="m prompts / turns / tokens"
        width={width()}
        height={overviewChartH()}
        days={report()!.days}
        series={agentSeries()}
        empty={`No agent records in the last ${days()} days.`}
      />
    )
  }

  const Reviews = () => {
    const rows = () => {
      const r = report()!
      return [
        { label: "reviews asked", values: r.reviews.requested, color: C.purple },
        { label: "approved", values: r.reviews.approved, color: C.green },
        { label: "changes asked", values: r.reviews.changesRequested, color: C.yellow },
        { label: "merged", values: r.reviews.merges, color: C.accent },
        { label: "pull requests", values: r.reviews.prs, color: C.cyan },
      ]
    }
    // The count ends at the card's edge.
    const gap = () => " ".repeat(Math.max(0, inner(width()) - REVIEW_LABEL_W - days() - TOK_W - 2))
    return (
      <Card title="Reviews and merges · per day" icon="review" width={width()}>
        <For each={rows()}>
          {(row) => (
            <text wrapMode="none">
              <span style={{ fg: C.dim }}>{`${fit(row.label, REVIEW_LABEL_W)} `}</span>
              <For each={runs(sparkCells(row.values, row.color))}>
                {(c) => <span style={{ fg: c.fg }}>{c.ch}</span>}
              </For>
              <span>{gap()}</span>
              <span
                style={{ fg: sum(row.values) ? C.text : C.faint }}
              >{` ${right(String(sum(row.values)), TOK_W)}`}</span>
            </text>
          )}
        </For>
      </Card>
    )
  }

  // ---- accounts and models
  const chosen = () => (providers().includes(provider()) ? provider() : "all")
  const mine = <T extends { agent: string | null }>(xs: T[]) =>
    chosen() === "all" ? xs : xs.filter((x) => x.agent === chosen())
  const accounts = () => mine(report()!.byAccount)
  type ShownModel = ModelUsage & { color: string; share: number }
  /** The provider's models, most tokens first, each with its colour and share of the tokens. */
  const models = createMemo((): ShownModel[] => {
    const r = report()
    if (!r) return []
    const list = mine(r.byModel)
    const total = list.reduce((n, m) => n + sum(m.tokens), 0)
    return list.map((m, i) => ({
      ...m,
      color: MODEL_COLORS[i % MODEL_COLORS.length]!,
      share: total ? Math.round((sum(m.tokens) / total) * 100) : 0,
    }))
  })

  const Chooser = () => (
    <box flexDirection="row" width={width()} paddingLeft={1} paddingBottom={1}>
      <text wrapMode="none">
        <span style={{ fg: C.dim }}>{"provider  "}</span>
        <For each={providers()}>
          {(p) => {
            const on = () => p === chosen()
            const color = () => (p === "all" ? C.accent : agentColor(p))
            return (
              <>
                <span style={{ fg: on() ? C.bg : color(), bg: on() ? color() : undefined }}>{` ${p} `}</span>
                <span> </span>
              </>
            )
          }}
        </For>
        <span style={{ fg: C.faint }}>{"  ↑↓ choose"}</span>
      </text>
    </box>
  )

  const ProviderTiles = () => {
    const agents = () => mine(report()!.byAgent)
    const of = (m: Metric) => {
      const xs = agents()
        .map((s) => s[m])
        .filter(known)
      return xs.length
        ? { total: xs.reduce((n, s) => n + sum(s), 0), today: xs.reduce((n, s) => n + (s[s.length - 1] ?? 0), 0) }
        : null
    }
    const cost = () => {
      const priced = accounts().filter((a) => a.costUSD !== null)
      if (!priced.length) return null
      const est = priced.some((a) => a.costSource === "estimated")
      return `${est ? "~" : ""}${money(priced.reduce((n, a) => n + a.costUSD!, 0))}${priced.length < accounts().length ? "+" : ""}`
    }
    const top = () => models()[0]
    return (
      <Tiles
        width={width()}
        tiles={[
          { label: "Prompts", color: of("prompts") ? C.accent : C.faint, ...count(of("prompts")) },
          { label: "Tokens", color: of("tokens") ? C.cyan : C.faint, ...count(of("tokens"), compact) },
          {
            label: "Cost",
            color: cost() ? C.yellow : C.faint,
            value: cost() ?? "unknown",
            sub: cost() ? "as the agents report it" : ["no agent reports it", "not reported"],
          },
          {
            label: "Most used model",
            color: top() ? top()!.color : C.faint,
            value: top() ? modelName(top()!.model) : "none recorded",
            sub: top()
              ? [
                  `${top()!.share}% of tokens · ${models().length} model${models().length === 1 ? "" : "s"}`,
                  `${top()!.share}% of tokens`,
                ]
              : `in the last ${days()} days`,
          },
        ]}
      />
    )
  }

  const Accounts = () => {
    const nameW = () => Math.max(10, Math.min(24, Math.max(0, ...accounts().map((a) => a.label.length))))
    // Spare room goes between the trend and the numbers, so the numbers end at the card's edge.
    const gap = () => " ".repeat(Math.max(0, inner(width()) - nameW() - days() - TOK_W - COST_W - 3))
    const costText = (a: { costUSD: number | null; costSource: string }) =>
      a.costUSD === null ? "unknown" : `${a.costSource === "estimated" ? "~" : ""}${money(a.costUSD)}`
    return (
      <Card title="Accounts · tokens, cost and plan limits" icon="accounts" width={width()}>
        <Show
          when={accounts().length}
          fallback={
            <text
              fg={C.dim}
            >{`No ${chosen() === "all" ? "agent" : chosen()} records in the last ${days()} days.`}</text>
          }
        >
          <text wrapMode="none" fg={C.faint}>
            {`${fit("account", nameW())} ${fit("per day", days())}${gap()} ${right("tokens", TOK_W)} ${right("cost", COST_W)}`}
          </text>
          <For each={accounts()}>
            {(a) => (
              <>
                <text wrapMode="none">
                  <span style={{ fg: agentColor(a.agent) }}>{`${fit(a.label, nameW())} `}</span>
                  <For each={runs(sparkCells(a.tokens, agentColor(a.agent)))}>
                    {(c) => <span style={{ fg: c.fg }}>{c.ch}</span>}
                  </For>
                  <span>{gap()}</span>
                  <span
                    style={{ fg: known(a.tokens) ? C.text : C.faint }}
                  >{` ${right(known(a.tokens) ? compact(sum(a.tokens)) : "unknown", TOK_W)}`}</span>
                  <span style={{ fg: a.costUSD === null ? C.faint : C.text }}>{` ${right(costText(a), COST_W)}`}</span>
                </text>
                {/* Plan limits under their account, in the same columns: meter, share used, reset. */}
                <For each={limitRows(a.limits as any, days())}>
                  {(l) => (
                    <text wrapMode="none">
                      <span style={{ fg: C.dim }}>{`  ${fit(l.name, nameW() - 2)} `}</span>
                      <Show when={l.bar} fallback={<span style={{ fg: C.border }}>{"░".repeat(days())}</span>}>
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

  const modelLabel = (m: ModelUsage) => (chosen() === "all" ? `${modelName(m.model)} · ${m.agent}` : modelName(m.model))
  /** The five busiest models get a line each; the rest share one. */
  const modelSeries = (): LineSeries[] => {
    const list = models()
    const top = list
      .slice(0, 5)
      .map((m) => ({ label: modelLabel(m), values: m.tokens, color: m.color, note: `${m.share}%` }))
    const rest = list.slice(5)
    if (!rest.length) return top
    const values = report()!.days.map((_, i) => rest.reduce((n, m) => n + (m.tokens[i] ?? 0), 0))
    return [
      ...top,
      { label: `${rest.length} more`, values, color: C.dim, note: `${rest.reduce((n, m) => n + m.share, 0)}%` },
    ]
  }
  const modelsPerRow = () => Math.max(1, Math.floor((inner(width()) + 2) / (MODEL_MIN_W + 2)))
  /** The model chart's rows: what the terminal leaves once the rest of the view has its rows; 6 to 12. */
  const modelsChartH = () => {
    const r = report()
    if (!r) return 6
    const shown = Math.max(1, models().length)
    const grid = 2 + Math.ceil(shown / modelsPerRow()) * 4 - 1
    const accountRows = Math.max(1, 1 + accounts().reduce((n, a) => n + 1 + limitRows(a.limits as any, 1).length, 0))
    const chooser = 2
    const fixed =
      TOP_ROWS +
      chooser +
      4 * tileRows(4) +
      (2 + accountRows) +
      lineCardChrome(width(), modelSeries()) +
      grid +
      noteLines().length +
      1
    return Math.max(6, Math.min(12, dims().height - fixed))
  }

  const Models = () => {
    const perRow = modelsPerRow
    /** Blocks share the card's width: the leftover columns go to each block evenly. */
    const blockW = () => Math.floor((inner(width()) + 2) / perRow()) - 2
    const grid = () => {
      const out: ShownModel[][] = []
      const list = models()
      for (let i = 0; i < list.length; i += perRow()) out.push(list.slice(i, i + perRow()))
      return out
    }
    const cache = (m: ModelUsage) => {
      if (m.cacheRead === null && m.cacheWrite === null) return "cache unknown"
      const read = m.cacheRead === null ? "read unknown" : `${compact(m.cacheRead)} read`
      const write = m.cacheWrite === null ? "write unknown" : `${compact(m.cacheWrite)} write`
      return `cache ${read} · ${write}`
    }
    return (
      <Card title="Models · tokens by kind" icon="models" width={width()}>
        <Show
          when={models().length}
          fallback={<text fg={C.dim}>{`No model recorded in the last ${days()} days.`}</text>}
        >
          <For each={grid()}>
            {(row, r) => (
              <>
                <Show when={r() > 0}>
                  <text> </text>
                </Show>
                <box flexDirection="row" columnGap={2}>
                  <For each={row}>
                    {(m) => (
                      <box flexDirection="column" width={blockW()}>
                        <text wrapMode="none">
                          <span style={{ fg: m.color }}>{"● "}</span>
                          <b>
                            <span style={{ fg: C.text }}>{fit(modelName(m.model), blockW() - 7)}</span>
                          </b>
                          <span style={{ fg: C.dim }}>{right(`${m.share}%`, 5)}</span>
                        </text>
                        <text wrapMode="none" fg={C.dim}>
                          {fit(
                            `  ${chosen() === "all" ? `${m.agent} · ` : ""}in ${compact(m.input)} · out ${compact(m.output)}`,
                            blockW(),
                          )}
                        </text>
                        <text wrapMode="none" fg={C.faint}>
                          {fit(`  ${cache(m)}`, blockW())}
                        </text>
                      </box>
                    )}
                  </For>
                </box>
              </>
            )}
          </For>
        </Show>
      </Card>
    )
  }

  // ---- projects
  const Projects = () => {
    const list = () => report()!.byProject
    const maxPrompts = () => Math.max(1, ...list().map((p) => sum(p.prompts)))
    const nameW = () => Math.min(20, Math.max(8, ...list().map((p) => p.label.length)))
    const NUM_W = 7
    const LIVE_W = 22
    const barW = () =>
      Math.max(6, Math.min(40, inner(width()) - nameW() - 1 - days() - 2 - (NUM_W + 1) * 2 - 2 - LIVE_W))
    return (
      <Card title={`Projects · last ${days()} days`} icon="repo" width={width()}>
        <Show
          when={list().length}
          fallback={<text fg={C.dim}>No saved projects yet: add one on the Projects tab (n).</text>}
        >
          <text wrapMode="none" fg={C.faint}>
            {`${fit("project", nameW())} ${fit("per day", days())}  ${fit("share of prompts", barW())} ${right("prompts", NUM_W)} ${right("tokens", NUM_W)}  now`}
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
                  <For each={runs(sparkCells(p.prompts, C.accent))}>
                    {(c) => <span style={{ fg: c.fg }}>{c.ch}</span>}
                  </For>
                  <span>{"  "}</span>
                  <span style={{ fg: C.accent }}>{"█".repeat(fill)}</span>
                  <span style={{ fg: C.border }}>{"░".repeat(barW() - fill)}</span>
                  <span style={{ fg: n ? C.text : C.faint }}>{` ${right(String(n), NUM_W)}`}</span>
                  <span style={{ fg: C.dim }}>{` ${right(compact(sum(p.tokens)), NUM_W)}  `}</span>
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

  const Notes = () => (
    <For each={noteLines()}>
      {(line) => (
        <text wrapMode="none" fg={C.faint}>
          {line}
        </text>
      )}
    </For>
  )

  const Body = () => (
    <box flexDirection="column" width={width()}>
      <Show when={view() === "overview"}>
        <OverviewTiles />
        <Calendar />
        <WorkOverTime />
      </Show>
      <Show when={view() === "accounts"}>
        <Chooser />
        <ProviderTiles />
        <Accounts />
        <LineCard
          title={`Tokens per day by model${chosen() === "all" ? "" : ` · ${chosen()}`}`}
          icon="activity"
          width={width()}
          height={modelsChartH()}
          days={report()!.days}
          series={modelSeries()}
          empty={`No model recorded in the last ${days()} days.`}
        />
        <Models />
      </Show>
      <Show when={view() === "projects"}>
        <Projects />
        <Reviews />
      </Show>
      <Notes />
    </box>
  )

  const keys = () =>
    [
      "← → views",
      view() === "accounts" ? "↑↓ provider" : view() === "overview" ? "m metric" : "",
      "r 7/14/30 days",
      "g refresh",
      TAB_KEYS,
      "esc back",
      "q quit",
    ]
      .filter(Boolean)
      .join("  ")

  return (
    <box flexDirection="column" width="100%" height="100%" backgroundColor={C.bg}>
      <HomeHeader
        tab="activity"
        right={loading() ? "reading the agents' records…" : report() ? `last ${days()} days` : ""}
      />
      {/* The views, in line with the cards. */}
      <box flexDirection="column" alignItems="center" paddingTop={1}>
        <box flexDirection="row" width={width()}>
          <text wrapMode="none">
            <For each={VIEWS}>
              {(v) => {
                const on = () => v.id === view()
                return (
                  <>
                    <span style={{ fg: on() ? C.bg : C.dim, bg: on() ? C.accent : undefined }}>{` ${v.label} `}</span>
                    <span>{"  "}</span>
                  </>
                )
              }}
            </For>
          </text>
          <box flexGrow={1} />
          <text wrapMode="none">
            <For each={RANGES}>
              {(n, i) => (
                <>
                  <span style={{ fg: C.faint }}>{i() ? " · " : ""}</span>
                  <span style={{ fg: n === days() ? C.accent : C.faint }}>{`${n} days`}</span>
                </>
              )}
            </For>
          </text>
        </box>
      </box>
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
        <text fg={C.dim} wrapMode="none">
          {fitHints(keys(), dims().width - 2)}
        </text>
      </box>
    </box>
  )
}
