/**
 * the Activity tab: what the agents did over the last 7, 14 or 30 days (r), in three views (← →):
 *   Overview             totals; a calendar of every day in the agents' records (a year at most)
 *                        with active days, streaks and the most used model beside it; work over
 *                        time as a line chart per agent (m: prompts, turns or tokens)
 *   Accounts and models  pick a provider (↑↓), then its accounts with cost and plan limits, its
 *                        tokens per day by model, and each model's input, output and cache
 *   Projects             every project: its days, its share of the work, what runs in it now;
 *                        reviews and merges per day
 * each section is a card. numbers that aren't known show as unknown, never as zero, and every
 * table keeps its columns: names padded, numbers right-aligned.
 *
 * its parts are in activity/: the data (state.ts), one module per view, the cards they share
 * (cards.tsx) and their sizes and formats (shared.ts). this module has the keys and the frame.
 */
import type { KeyEvent } from "@opentui/core"
import { useKeyboard } from "@opentui/solid"
import { For, Show } from "solid-js"
import type { ArcoClient } from "@arco/core"
import { C } from "../ui/theme.ts"
import { fitHints } from "../ui/meters.ts"
import { HomeHeader, TAB_KEYS, tabKey, type HomeTab } from "./tabs.tsx"
import { METRICS, RANGES, step, VIEWS } from "./activity/shared.ts"
import { click } from "../ui/mouse.ts"
import { createActivity } from "./activity/state.ts"
import { OverviewView } from "./activity/overview.tsx"
import { AccountsView } from "./activity/accounts.tsx"
import { ProjectsView } from "./activity/projects.tsx"

export function Activity(props: {
  client: ArcoClient
  tab: HomeTab
  onTab: (t: HomeTab) => void
  onBack: () => void
  onQuit: () => void
}) {
  const a = createActivity(props.client)
  const { dims, width, report, error, loading, setLoading, days, setDays, view, setView, load } = a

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
      return a.setProvider((p) =>
        step(a.providers(), a.providers().includes(p) ? p : "all", key.name === "down" ? 1 : -1),
      )
    if (key.name === "m") return a.setMetric((m) => step(METRICS, m, 1))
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

  const Notes = () => (
    <For each={a.noteLines()}>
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
        <OverviewView a={a} />
      </Show>
      <Show when={view() === "accounts"}>
        <AccountsView a={a} />
      </Show>
      <Show when={view() === "projects"}>
        <ProjectsView a={a} />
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
        onTab={props.onTab}
        tab="activity"
        right={loading() ? "reading the agents' records…" : report() ? `last ${days()} days` : ""}
      />
      {/* the views, in line with the cards. */}
      <box flexDirection="column" alignItems="center" paddingTop={1}>
        <box flexDirection="row" width={width()}>
          <For each={VIEWS}>
            {(v) => {
              const on = () => v.id === view()
              return (
                <text wrapMode="none" {...click(() => setView(v.id))}>
                  <span style={{ fg: on() ? C.bg : C.dim, bg: on() ? C.accent : undefined }}>{` ${v.label} `}</span>
                  <span>{"  "}</span>
                </text>
              )
            }}
          </For>
          <box flexGrow={1} />
          <For each={RANGES}>
            {(n, i) => (
              <text
                wrapMode="none"
                {...click(() => {
                  if (n === days()) return
                  setDays(n)
                  setLoading(true)
                  void load()
                })}
              >
                <span style={{ fg: C.faint }}>{i() ? " · " : ""}</span>
                <span style={{ fg: n === days() ? C.accent : C.faint }}>{`${n} days`}</span>
              </text>
            )}
          </For>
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
