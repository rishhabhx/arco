/** the Activity tab's Projects: every project, its days, its share of the work and what runs in it now; reviews and merges per day. */
import { For, Show } from "solid-js"
import { C } from "../../ui/theme.ts"
import { compact, fit, right, runs, sparkCells } from "../../ui/meters.ts"
import { Card } from "../../ui/card.tsx"
import { inner, REVIEW_LABEL_W, sum, TOK_W } from "./shared.ts"
import type { ActivityState } from "./state.ts"

export function ProjectsView(p: { a: ActivityState }) {
  const { width, report, days } = p.a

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
    // the count ends at the card's edge.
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

  return (
    <>
      <Projects />
      <Reviews />
    </>
  )
}
