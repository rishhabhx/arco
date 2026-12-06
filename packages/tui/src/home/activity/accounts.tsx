/**
 * the Activity tab's Accounts and models: pick a provider (↑↓), then its accounts with cost and
 * plan limits, its tokens per day by model, and each model's input, output and cache.
 */
import { createMemo, For, Show } from "solid-js"
import type { ModelUsage } from "@arco/core"
import { C } from "../../ui/theme.ts"
import { compact, fit, limitRows, modelName, right, runs, sparkCells } from "../../ui/meters.ts"
import { Card } from "../../ui/card.tsx"
import {
  agentColor,
  COST_W,
  count,
  inner,
  known,
  type Metric,
  MODEL_COLORS,
  MODEL_MIN_W,
  money,
  sum,
  TOK_W,
  TOP_ROWS,
} from "./shared.ts"
import { LineCard, lineCardChrome, type LineSeries, Tiles } from "./cards.tsx"
import type { ActivityState } from "./state.ts"

type ShownModel = ModelUsage & { color: string; share: number }

export function AccountsView(p: { a: ActivityState }) {
  const { dims, width, report, days, providers, chosen, mine, tileRows, noteLines } = p.a
  const accounts = () => mine(report()!.byAccount)
  /** the provider's models, most tokens first, each with its colour and share of the tokens. */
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
    // spare room goes between the trend and the numbers, so the numbers end at the card's edge.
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
                {/* plan limits under their account, in the same columns: meter, share used, reset. */}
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
  /** the five busiest models get a line each; the rest share one. */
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
  /** the model chart's rows: what the terminal leaves once the rest of the view has its rows; 6 to 12. */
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
    /** blocks share the card's width: the leftover columns go to each block evenly. */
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

  return (
    <>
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
    </>
  )
}
