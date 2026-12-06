/**
 * the Activity tab's data: the agents' records over the chosen range (and a year of them for the
 * calendar), arco's sessions and events, read again every 15 seconds; and what the views share:
 * the metric, the range, the view, the provider chosen, and the notes under the cards.
 */
import path from "node:path"
import { useTerminalDimensions } from "@opentui/solid"
import { createMemo, createSignal, onCleanup, onMount } from "solid-js"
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
  type ProjectView,
  type SessionInfo,
} from "@arco/core"
import { sessionCounts } from "../../ui/theme.ts"
import { wrapWords } from "../../ui/meters.ts"
import { HISTORY_DAYS, type Metric, PROVIDERS, type View } from "./shared.ts"
import { tilesPerRow } from "./cards.tsx"

// one scanner for the process: going back to the tab only reads what the agents wrote since. what it
// reads is kept in arco's home, so work stays in the history after an agent deletes its record.
const scanner = new ActivityScanner({ historyFile: path.join(paths.home, ACTIVITY_HISTORY_FILE) })

export function createActivity(client: ArcoClient) {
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
        client.request("session.list"),
        client.request("project.list").catch(() => []),
        client.request("account.list"),
        client.request("activity.events", { since }).catch(() => []),
      ])) as [SessionInfo[], ProjectView[], AccountInfo[], ActivityEvent[]]
      // a year of records for the calendar; the range's graphs take their days from the same read.
      // turns carried to another account by a switch count once, for the account that did them.
      const records = await scanner.scan(
        watchRoots({ listAccounts: () => accounts }),
        Math.max(n, HISTORY_DAYS),
        Date.now(),
        loadCarried(),
      )
      // a newer load (the range changed meanwhile) wins.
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

  /** providers with anything in the window, in a fixed order, after "all". */
  const providers = createMemo(() => {
    const r = report()
    const seen = new Set<string>([
      ...(r?.byAgent ?? []).map((s) => s.agent ?? ""),
      ...(r?.byAccount ?? []).map((a) => a.agent ?? ""),
      ...(r?.byModel ?? []).map((m) => m.agent),
    ])
    return ["all", ...PROVIDERS.filter((p) => seen.has(p))]
  })
  const chosen = () => (providers().includes(provider()) ? provider() : "all")
  /** what belongs to the chosen provider: everything for "all". */
  const mine = <T extends { agent: string | null }>(xs: T[]) =>
    chosen() === "all" ? xs : xs.filter((x) => x.agent === chosen())
  /** the rows a row of n tiles takes. */
  const tileRows = (n: number) => Math.ceil(n / tilesPerRow(n, width()))
  /** the notes under the cards, wrapped to the width, each line after a note's first indented under it. */
  const noteLines = () =>
    (report()?.notes ?? []).flatMap((n) => wrapWords(n, width() - 3).map((l, i) => (i ? "   " : " · ") + l))

  return {
    dims,
    width,
    report,
    history,
    now,
    error,
    loading,
    setLoading,
    metric,
    setMetric,
    days,
    setDays,
    view,
    setView,
    setProvider,
    load,
    providers,
    chosen,
    mine,
    tileRows,
    noteLines,
  }
}

export type ActivityState = ReturnType<typeof createActivity>
