/** What the Activity tab's parts share: its metrics, ranges and views, the column widths of its tables, and number formats. */
import { AGENT_COLOR, C } from "../../ui/theme.ts"

export type Metric = "prompts" | "turns" | "tokens"

export const METRICS: Metric[] = ["prompts", "turns", "tokens"]

export const RANGES = [7, 14, 30]

export type View = "overview" | "accounts" | "projects"

export const VIEWS: { id: View; label: string }[] = [
  { id: "overview", label: "Overview" },
  { id: "accounts", label: "Accounts and models" },
  { id: "projects", label: "Projects" },
]

/** Agents in the order the provider chooser lists them. */
export const PROVIDERS = ["claude", "codex", "antigravity", "opencode", "grok", "fx"]

/** Model lines and dots, by rank: distinct from each other and from the background. */
export const MODEL_COLORS = [C.accent, C.green, C.yellow, C.purple, C.cyan, "#f0883e", "#db61a2", C.red]

/** The chart's label column: "  139 ┤". */
export const AXIS_W = 6

/** Number columns shared by the tables. */
export const TOK_W = 7

export const COST_W = 10

export const REVIEW_LABEL_W = 14

/** The narrowest a model's block in the model grid gets. */
export const MODEL_MIN_W = 34

/** How far back the calendar of days reads the agents' records: 53 weeks. */
export const HISTORY_DAYS = 371

/** The calendar: weekday names on the left, at least a quarter of weeks, the stats beside it. */
export const WEEKDAYS = ["    ", "Mon ", "    ", "Wed ", "    ", "Fri ", "    "]

export const WEEKDAY_W = 4

export const MIN_WEEKS = 13

export const STATS_LABEL_W = 16

export const STATS_W = 46

export const STATS_GAP = 6

export const sum = (xs: (number | null)[]) => xs.reduce<number>((n, v) => n + (v ?? 0), 0)

export const known = (xs: (number | null)[]) => xs.some((v) => v !== null)

export const agentColor = (agent: string | null) => AGENT_COLOR[agent ?? ""] ?? C.text

export const money = (n: number) => `$${n.toFixed(2)}`

/** Inside a card: less its border and padding. */
export const inner = (w: number) => w - 4

/** Rows above the cards: the header, the views and the space around them. */
export const TOP_ROWS = 4

/** The item `by` steps from `at` in `list`, round from the end to the start. */
export const step = <T>(list: T[], at: T, by: number) => list[(list.indexOf(at) + by + list.length) % list.length]!

/** A tile's number and the line under it: its total and today's, or that it isn't recorded. */
export const count = (x: { total: number; today: number } | null, f = (n: number) => String(n)) => ({
  value: x ? f(x.total) : "unknown",
  sub: x ? `${f(x.today)} today` : "not recorded",
})
