/** the Activity tab's cards: number tiles, laid out to fit, and line charts with their legends. */
import { createMemo, For, Show } from "solid-js"
import { C } from "../../ui/theme.ts"
import { axisLabels, dayLabels, fit, lineChart, right, runs } from "../../ui/meters.ts"
import { Card } from "../../ui/card.tsx"
import type { IconName } from "../../ui/icons.ts"
import { AXIS_W, known, inner } from "./shared.ts"

/** one total: its name in the border, the number large, what it's made of under it. */
export function Tile(p: { label: string; value: string; color: string; sub: string; width: number }) {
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

/** tiles to a row: as many as the width takes, spread evenly over the rows (four are two and two, not three and one). */
export function tilesPerRow(n: number, width: number): number {
  const most = Math.min(n, width >= 108 ? 6 : width >= 66 ? 3 : 2)
  return Math.max(1, Math.ceil(n / Math.ceil(n / Math.max(1, most))))
}

/** tiles across the full width, the leftover columns one each to the first tiles. */
export function Tiles(p: {
  width: number
  tiles: { label: string; value: string; color: string; sub: string | string[] }[]
}) {
  const perRow = () => tilesPerRow(p.tiles.length, p.width)
  const tileW = (i: number) => {
    const free = p.width - (perRow() - 1)
    const base = Math.floor(free / perRow())
    return base + (i % perRow() < free - base * perRow() ? 1 : 0)
  }
  /** the first wording, longest first, that fits its tile. */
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

export interface LineSeries {
  label: string
  values: (number | null)[]
  color: string
  /** what the legend says beside the name: its total, a share, or "unknown". */
  note: string
}

/** the columns a line card's plot gets, after the value axis. */
export const plotWidth = (cardW: number) => inner(cardW) - AXIS_W - 2

/** a chart's legend as columns: name padded, note right-aligned, as many to a line as fit. */
export function legendLayout(series: LineSeries[], plotW: number) {
  const nameW = Math.max(4, ...series.map((s) => s.label.length))
  const noteW = Math.max(1, ...series.map((s) => s.note.length))
  const itemW = 2 + nameW + 1 + noteW + 3
  const perLine = Math.max(1, Math.floor((plotW + 3) / itemW))
  const lines: LineSeries[][] = []
  for (let i = 0; i < series.length; i += perLine) lines.push(series.slice(i, i + perLine))
  return { lines, nameW, noteW }
}

/** the rows a line card takes besides its plot: the borders, the dates and the legend. */
export const lineCardChrome = (cardW: number, series: LineSeries[]) =>
  3 + legendLayout(series, plotWidth(cardW)).lines.length

/** a line chart in a card: values up the left, dates under it, a legend of every series. */
export function LineCard(p: {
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
