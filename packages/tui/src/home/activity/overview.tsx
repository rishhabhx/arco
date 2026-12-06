/**
 * the Activity tab's Overview: totals; a calendar of every day in the agents' records (a year at
 * most) with active days, streaks and the most used model beside it; work over time as a line
 * chart per agent (m: prompts, turns or tokens).
 */
import { createMemo, For, Show } from "solid-js"
import { C } from "../../ui/theme.ts"
import { calendar, compact, fit, HEAT, heatLevels, modelName, runs, shortDate, type Cell } from "../../ui/meters.ts"
import { Card } from "../../ui/card.tsx"
import {
  agentColor,
  count,
  HISTORY_DAYS,
  inner,
  known,
  type Metric,
  MIN_WEEKS,
  money,
  STATS_GAP,
  STATS_LABEL_W,
  STATS_W,
  sum,
  TOP_ROWS,
  WEEKDAY_W,
  WEEKDAYS,
} from "./shared.ts"
import { LineCard, lineCardChrome, type LineSeries, Tiles } from "./cards.tsx"
import type { ActivityState } from "./state.ts"

export function OverviewView(p: { a: ActivityState }) {
  const { dims, width, report, history, now, metric, days, tileRows, noteLines } = p.a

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
      // a total missing some accounts is a lower bound, and says so ("+").
      cost: cost === null ? null : `${estimated ? "~" : ""}${money(cost)}${unpriced ? "+" : ""}`,
      costSub:
        cost === null
          ? ["no agent reports it", "not reported"]
          : unpriced
            ? [`${unpriced} account${unpriced > 1 ? "s" : ""} unknown`, `${unpriced} unknown`]
            : [estimated ? "at API prices" : "as reported"],
    }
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

  // ---- work over time
  // the busiest agent first: its line lies on top and it leads the legend; unknown ones last.
  const agentSeries = (): LineSeries[] =>
    [...report()!.byAgent]
      .sort((a, b) => Number(known(b[metric()])) - Number(known(a[metric()])) || sum(b[metric()]) - sum(a[metric()]))
      .map((s) => ({
        label: s.label,
        values: s[metric()],
        color: agentColor(s.agent),
        note: known(s[metric()]) ? compact(sum(s[metric()])) : "unknown",
      }))
  /** the chart's rows: what the terminal leaves once everything else on the view has its rows; 6 to 16. */
  const overviewChartH = () => {
    const r = report()
    if (!r) return 6
    const fixed =
      TOP_ROWS + 4 * tileRows(6) + calendarRows() + lineCardChrome(width(), agentSeries()) + noteLines().length + 1
    return Math.max(6, Math.min(16, dims().height - fixed))
  }

  // ---- the calendar of days
  /**
   * how the calendar lies: from the week of the first day in the records (a quarter at least, a
   * year at most, as many weeks as fit), two columns to a week when they fit, the stats beside it
   * when they fit, under it otherwise. days before the records start are unknown: left blank.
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
  /** the stats over every day in the records, label and value. */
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
  /** the calendar card's rows: borders, months, seven days, the legend, and the stats when they sit under it. */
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

  return (
    <>
      <OverviewTiles />
      <Calendar />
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
    </>
  )
}
