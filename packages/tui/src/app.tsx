/**
 * The arco dashboard for a project, in cards like the other screens.
 *
 * Header: the project and its views (1 terminal, 2 diff, 3 activity), what its agents are doing.
 * Left: a card of every session (status, agent@account, changes, views), and one of the files
 * agents share when they do. Right: the selected session in a card whose top edge says which it
 * is: its live terminal (an embedded terminal emulator attached to the daemon's PTY), its diff, or
 * its details, usage, plan limits and events.
 *
 * Sessions live in the daemon, so quitting the dashboard never stops an agent.
 */
import path from "node:path"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import {
  createCliRenderer,
  EmbeddedTerminalRenderable,
  RGBA,
  SyntaxStyle,
  type BoxRenderable,
  type KeyEvent,
  type TerminalColors,
} from "@opentui/core"
import { render, useKeyboard, useTerminalDimensions } from "@opentui/solid"
import {
  batch,
  createEffect,
  createMemo,
  createSignal,
  For,
  Match,
  on,
  onCleanup,
  onMount,
  Show,
  Switch,
} from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import {
  ADAPTERS,
  ArcoClient,
  isDaemonRunning,
  isInside,
  loadUserConfig,
  resetFromText,
  noticeKind,
  onDaemonGone,
  reconnectDaemon,
  roleOf,
  sessionPref,
  type DaemonGone,
  openInTerminal,
  samePath,
  sessionHome,
  VERSION,
  type AgentKind,
  type Attachment,
  type ConflictReport,
  type ProjectView,
  type SessionInfo,
} from "@arco/core"
import { formatCount, paths, ReplyFilter, summarizeUsage } from "@arco/core"
import {
  EFFORT_AGENTS,
  listModels,
  loadSettings,
  resolveTask,
  TASK_TYPES,
  type AgentModels,
  type TaskType,
} from "@arco/core"
import {
  AGENT_COLOR,
  ago,
  C,
  filetypeOf,
  isSnoozed,
  sessionCounts,
  shortPath,
  splitPatch,
  statusLook,
} from "./theme.ts"
import { paletteSequences } from "./palette.ts"
import { sessionsLine, Splash, type Step } from "./splash.tsx"
import { Projects } from "./projects.tsx"
import { Settings, type HomeTab } from "./home.tsx"
import { Activity } from "./activity.tsx"
import { fit, fitKeys, limitRows, right } from "./meters.ts"
import { Card, FramedCard, type Seg } from "./card.tsx"
import { fileLead, icon, lead, loadIconStyle, type IconName } from "./icons.ts"
import { Switcher, SWITCH_H, SWITCH_W, whoIs, type AccountRow } from "./switcher.tsx"
import { PREFS_H, PREFS_W, SessionPrefs } from "./sessionprefs.tsx"
import { Picker, type PickItem } from "./picker.tsx"
import { Accounts } from "./accounts.tsx"
import { Skills } from "./skills.tsx"

const SIDEBAR_DEFAULT = 38
const SIDEBAR_MIN = 24
/** Columns the main pane keeps however wide the sidebar gets. */
const PANE_MIN = 40
/** The new-session form: 72 cells wide, less its border and padding. */
const FORM_INNER_W = 68
/** Dashboard layout remembered between runs (not settings: those live in config.toml). */
const uiStateFile = () => path.join(paths.home, "ui.json")
function loadUiState(): { sidebarWidth?: number } {
  try {
    return JSON.parse(readFileSync(uiStateFile(), "utf8"))
  } catch {
    return {}
  }
}
const AGENTS: AgentKind[] = ["claude", "codex", "opencode", "antigravity", "grok", "fx", "shell"]
type View = "terminal" | "diff" | "activity"
const VIEWS: { id: View; label: string; icon: IconName }[] = [
  { id: "terminal", label: "Terminal", icon: "terminal" },
  { id: "diff", label: "Diff", icon: "diff" },
  { id: "activity", label: "Activity", icon: "events" },
]
/** The diff view's file list. */
const FILES_W = 34

interface DiffState {
  sessionId: string
  files: { path: string; status: string; additions: number | null; deletions: number | null }[]
  patches: { path: string; patch: string }[]
  truncated: boolean
  loading: boolean
  error: string | null
}

const isDetachKey = (key: KeyEvent) => key.raw === "\x1d" || (key.ctrl && key.name === "]")

function App(props: {
  client: ArcoClient
  project: ProjectView
  /** A session to open on, typing into its terminal (a sign-in started from the Accounts tab). */
  focus?: string | null
  /** The session to select first (the one selected before the daemon restarted), and where selection goes. */
  select?: string | null
  onSelect?: (id: string | null) => void
  back: () => void
  quit: () => void
  renderer: Awaited<ReturnType<typeof createCliRenderer>>
}) {
  const { client, renderer } = props
  // As it is now: selecting the first session as they load reports that selection back up.
  const reselect = props.select
  const dims = useTerminalDimensions()
  const [state, setState] = createStore<{
    sessions: SessionInfo[]
    conflicts: ConflictReport[]
    accounts: AccountRow[]
  }>({
    sessions: [],
    conflicts: [],
    accounts: [],
  })
  const [selectedId, setSelectedId] = createSignal<string | null>(null)
  const [view, setView] = createSignal<View>("terminal")
  const [mode, setMode] = createSignal<"nav" | "terminal">("nav")
  const [tick, setTick] = createSignal(0)
  const [toast, setToast] = createSignal<{ text: string; error?: boolean } | null>(null)
  const [confirm, setConfirm] = createSignal<string | null>(null)
  const [dialog, setDialog] = createSignal(false)
  /** The session being switched to another account or model (w). */
  const [switching, setSwitching] = createSignal<string | null>(null)
  /** The session whose own settings are open (e). */
  const [prefsFor, setPrefsFor] = createSignal<string | null>(null)
  /** A list over the dashboard: Ctrl+K's sessions, or ! a project's scripts. */
  const [picking, setPicking] = createSignal<{
    title: string
    items: PickItem[]
    empty: string
    pick: (i: number) => void
  } | null>(null)
  const [diff, setDiff] = createSignal<DiffState | null>(null)
  const [diffIndex, setDiffIndex] = createSignal(0)
  /** The diff view shows every change (null), or what one turn changed; with the session's turns. */
  const [diffTurn, setDiffTurn] = createSignal<number | null>(null)
  const [turns, setTurns] = createSignal<{ n: number; at: number; files: number | null }[]>([])
  // Another session: its every change again.
  createEffect(on(selectedId, () => setDiffTurn(null), { defer: true }))
  const [events, setEvents] = createSignal<{ ts: number; type: string; data: any }[]>([])

  // ---- data

  // The project's sessions, or (f) every session arco knows of.
  const [scope, setScope] = createSignal<"project" | "all">("project")
  const repoKey = (p: string | null) => (p ? p.replace(/[\\/]+$/, "").toLowerCase() : "")
  const inProject = (p: string | null) => isInside(props.project.path, p)
  /** A repo by its place in the project ("backend", or the project's name for its own folder). */
  const repoLabel = (p: string | null) =>
    !p
      ? "no repository"
      : inProject(p)
        ? path.relative(props.project.path, p).replaceAll("\\", "/") || props.project.name
        : p.split(/[\\/]/).filter(Boolean).pop()!
  const visibleSessions = createMemo(() =>
    scope() === "project" ? state.sessions.filter((s) => inProject(sessionHome(s))) : state.sessions,
  )

  /** Sessions grouped by repository (the project's first), reviews nested under their author. */
  const grouped = createMemo(() => {
    const all = [...visibleSessions()].sort((a, b) => b.createdAt - a.createdAt)
    const repos = new Map<string, { path: string | null; sessions: SessionInfo[]; last: number }>()
    for (const s of all) {
      const k = repoKey(sessionHome(s))
      const g = repos.get(k) ?? { path: sessionHome(s), sessions: [], last: 0 }
      g.sessions.push(s)
      g.last = Math.max(g.last, s.lastActivityAt ?? s.updatedAt)
      repos.set(k, g)
    }
    const groups = [...repos.entries()].sort(
      ([, a], [, b]) => Number(inProject(b.path)) - Number(inProject(a.path)) || b.last - a.last,
    )
    return groups.map(([, g]) => {
      // Snoozed ones last.
      const top = g.sessions
        .filter((s) => !s.parentId || !g.sessions.some((p) => p.id === s.parentId))
        .sort((x, y) => Number(isSnoozed(x)) - Number(isSnoozed(y)))
      const rows: { s: SessionInfo; depth: number }[] = []
      const seen = new Set<string>()
      // Hand-offs and reviews nest under the session they came from, at any depth (indent capped).
      const walk = (s: SessionInfo, depth: number) => {
        if (seen.has(s.id)) return
        seen.add(s.id)
        rows.push({ s, depth: Math.min(depth, 3) })
        for (const child of g.sessions.filter((c) => c.parentId === s.id).reverse()) walk(child, depth + 1)
      }
      for (const s of top) walk(s, 0)
      return { path: g.path, rows }
    })
  })
  const ordered = createMemo(() => grouped().flatMap((g) => g.rows))
  const selected = createMemo(() => state.sessions.find((s) => s.id === selectedId()))
  // Sessions that arrive after the dashboard opens (agents found in their records): the first is selected.
  createEffect(() => {
    if (!selected() && ordered()[0]) setSelectedId(ordered()[0]!.s.id)
  })
  const live = (s?: SessionInfo) => Boolean(s && ["starting", "working", "waiting"].includes(s.status))
  /** Running, held by its usage limit, and the agent said when that resets. */
  const limitKnown = (s?: SessionInfo) => Boolean(s && live(s) && s.meta.blocker === "usage limit" && s.meta.limitReset)
  const resumeKey = () => {
    const s = selected()
    return limitKnown(s) ? (s!.meta.resumeAtReset ? "R cancel resume" : "R resume at reset") : "R resume"
  }
  const clockAt = (at: number) => {
    const d = new Date(at)
    const time = d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
    return d.toDateString() === new Date().toDateString()
      ? time
      : `${d.toLocaleDateString(undefined, { weekday: "short" })} ${time}`
  }
  // The sidebar is resized by dragging its edge or with < and >; it always leaves the pane PANE_MIN
  // columns, and the width is remembered. One column between them is the drag handle.
  const [sidebarWant, setSidebarWant] = createSignal(loadUiState().sidebarWidth ?? SIDEBAR_DEFAULT)
  const [dragging, setDragging] = createSignal(false)
  const fitSidebar = (w: number) => Math.max(SIDEBAR_MIN, Math.min(Math.round(w), dims().width - PANE_MIN - 1))
  const side = createMemo(() => fitSidebar(sidebarWant()))
  let saveTimer: ReturnType<typeof setTimeout> | undefined
  const resizeSidebar = (w: number) => {
    setSidebarWant(fitSidebar(w))
    clearTimeout(saveTimer)
    saveTimer = setTimeout(() => {
      try {
        mkdirSync(paths.home, { recursive: true })
        writeFileSync(uiStateFile(), JSON.stringify({ ...loadUiState(), sidebarWidth: sidebarWant() }, null, 2) + "\n")
      } catch {}
    }, 400)
  }
  /** The main card, right of the sidebar and its edge. */
  const mainW = createMemo(() => Math.max(24, dims().width - side() - 1))
  /** The embedded terminal: the main card less its border and a column of room each side; the rows the header, the footer and the card's edges leave. */
  const pane = createMemo(() => ({ cols: Math.max(20, mainW() - 4), rows: Math.max(5, dims().height - 4) }))

  const flash = (text: string, error = false) => {
    setToast({ text, error })
    setTimeout(() => setToast((t) => (t?.text === text ? null : t)), 4500)
  }
  const run = async (label: string, fn: () => Promise<unknown>) => {
    try {
      await fn()
    } catch (e: any) {
      flash(`${label}: ${e?.message ?? e}${e?.next ? `  (${e.next})` : ""}`, true)
    }
  }

  const upsert = (s: SessionInfo) => {
    const i = state.sessions.findIndex((x) => x.id === s.id)
    if (i >= 0) setState("sessions", i, reconcile(s))
    else setState("sessions", (list) => [s, ...list])
  }

  onMount(async () => {
    const snap = await client.request("subscribe")
    batch(() => {
      setState("sessions", snap.sessions)
      setState("conflicts", snap.conflicts)
    })
    if (props.focus && state.sessions.some((x) => x.id === props.focus)) {
      // Opened to sign in: straight into the login's terminal, once it is attached.
      setSelectedId(props.focus)
      setView("terminal")
      const tryEnter = (n: number) =>
        term && selected()?.id === props.focus ? enterTerminal() : n > 0 && setTimeout(() => tryEnter(n - 1), 200)
      setTimeout(() => tryEnter(20), 200)
    } else if (reselect && ordered().some((r) => r.s.id === reselect)) setSelectedId(reselect)
    else if (!selectedId() && ordered()[0]) setSelectedId(ordered()[0]!.s.id)
    void refreshAccounts()
    void client.request("conflicts.scan", {}).catch(() => {})
  })
  const offs = [
    client.on("session.updated", (s: SessionInfo) => {
      const prev = state.sessions.find((x) => x.id === s.id)
      if (prev) ring(prev, s)
      upsert(s)
    }),
    client.on("session.removed", (e: { id: string }) => {
      setState("sessions", (l) => l.filter((s) => s.id !== e.id))
      if (selectedId() === e.id) setSelectedId(ordered()[0]?.s.id ?? null)
    }),
    client.on("conflicts.updated", (r: ConflictReport) => {
      setState("conflicts", (list) => [...list.filter((x) => x.repoPath !== r.repoPath), r])
    }),
  ]
  // The terminal's title says how many agents need you; the bell rings when one starts to.
  let cfgAt = 0
  let cfg = loadUserConfig()
  const config = () => {
    if (Date.now() - cfgAt > 2000) {
      cfgAt = Date.now()
      cfg = loadUserConfig()
    }
    return cfg
  }
  const ring = (prev: SessionInfo, next: SessionInfo) => {
    const kind = noticeKind(prev, next)
    if (!kind || roleOf(next)) return
    const c = config()
    if (!c.notify.bell || !sessionPref(next.meta, "notify", c) || (kind === "finished" && !c.notify.finished)) return
    // Typing into it: the user sees it already.
    if (mode() === "terminal" && selectedId() === next.id) return
    process.stdout.write("\x07")
  }
  createEffect(() => {
    const n = state.sessions.filter((s) => s.kind !== "external" && s.status === "waiting" && s.attention).length
    renderer.setTerminalTitle(
      n ? `arco code · ${n} need${n === 1 ? "s" : ""} you` : `arco code · ${props.project.name}`,
    )
  })
  onCleanup(() => renderer.setTerminalTitle("arco code"))

  // Not the empty selection it opens with: that would forget the one to select again.
  createEffect(() => {
    const id = selectedId()
    if (id) props.onSelect?.(id)
  })
  const timer = setInterval(() => setTick((t) => t + 1), 120)
  const conflictTimer = setInterval(() => void client.request("conflicts.scan", {}).catch(() => {}), 45_000)
  onCleanup(() => {
    for (const off of offs) off()
    clearInterval(timer)
    clearInterval(conflictTimer)
  })

  // With who each is signed in as (the daemon asks the agents at most every two minutes).
  const refreshAccounts = async () =>
    setState("accounts", reconcile(await client.request("account.list", { status: true })))

  // ---- embedded terminal: one EmbeddedTerminalRenderable attached to the daemon's PTY for the selected session

  let host: BoxRenderable | undefined
  let term: EmbeddedTerminalRenderable | null = null
  let att: Attachment | null = null
  let attachSeq = 0

  // The user's terminal colours (palette, default text and background), asked for at startup and
  // updated whenever the renderer learns newer ones. Every embedded terminal starts with them, so
  // agents look here as they would in that terminal, and the daemon gets them to answer agents
  // that ask the terminal for its colours. A terminal that doesn't answer leaves both as they were.
  let outerColors: TerminalColors | null = null
  const applyOuterColors = (colors: TerminalColors) => {
    outerColors = colors
    term?.write(paletteSequences(colors))
    const known = {
      palette: colors.palette,
      foreground: colors.defaultForeground,
      background: colors.defaultBackground,
    }
    if (known.foreground || known.background || known.palette.some(Boolean))
      void client.request("colors.set", known).catch(() => {})
  }
  void renderer.getPalette({ size: 16, timeout: 1500 }).then(applyOuterColors, () => {})
  renderer.on("palette", applyOuterColors)
  onCleanup(() => renderer.off("palette", applyOuterColors))

  const teardown = () => {
    attachSeq++
    if (att) void att.detach()
    att = null
    if (term) {
      host?.remove(term)
      term.destroy()
    }
    term = null
  }

  const attachTo = async (s: SessionInfo | undefined) => {
    teardown()
    const seq = attachSeq
    if (!s || !host || s.kind === "external") return
    const t = new EmbeddedTerminalRenderable(renderer, {
      id: `term-${s.id}-${seq}`,
      cols: s.cols,
      rows: s.rows,
      width: s.cols,
      height: s.rows,
      maxScrollback: 256 * 1024,
      // Only the focused dashboard forwards keys and terminal replies, so a background view
      // never answers the agent's terminal queries twice. Replies the daemon gives itself are
      // never forwarded.
      onData: (d, source) => {
        if (mode() !== "terminal" || !att) return
        if (source !== "response" || !att.answersQueries) return att.write(d)
        const kept = replies.filter(d).data
        if (kept.length) att.write(kept)
      },
      onMouseDown: () => enterTerminal(),
    })
    host.add(t)
    term = t
    if (outerColors) t.write(paletteSequences(outerColors))
    const replies = new ReplyFilter()
    try {
      const a = await client.attach(s.id, {
        cols: pane().cols,
        rows: pane().rows,
        interactive: true,
        claim: false,
        onData: (d) => {
          replies.noteOutput(d)
          t.write(d)
        },
      })
      if (seq !== attachSeq) return void a.detach()
      att = a
    } catch (e: any) {
      t.write(`\r\n[arco] could not attach: ${e?.message ?? e}\r\n`)
    }
  }

  createEffect(
    on([selectedId, view], ([id, v]) => {
      if (mode() === "terminal") leaveTerminal()
      if (v === "terminal") void attachTo(state.sessions.find((s) => s.id === id))
      else teardown()
      if (v === "diff" && id) void loadDiff(id)
      if (v === "activity" && id) void loadEvents(id)
    }),
  )
  // The emulator always matches the PTY's size; the pane clips it if another terminal owns a larger size.
  createEffect(() => {
    const s = selected()
    if (term && s && (term.width !== s.cols || term.height !== s.rows)) {
      term.width = s.cols
      term.height = s.rows
    }
  })
  createEffect(
    on(pane, (p) => {
      if (mode() === "terminal") att?.resize(p.cols, p.rows, true)
    }),
  )
  onCleanup(teardown)

  const enterTerminal = () => {
    const s = selected()
    if (s?.kind === "external") {
      flash(
        `${s.id} runs ${s.meta.where ? `in ${s.meta.where}` : "outside arco"}; arco can't type into it. A adopts it into arco.`,
      )
      return
    }
    if (!s || !term) return
    if (!live(s)) {
      flash(`${s.id} is not running. Press R to resume it.`)
      return
    }
    setMode("terminal")
    term.focus()
    att?.claim(pane().cols, pane().rows)
  }
  const leaveTerminal = () => {
    setMode("nav")
    term?.blur()
  }

  // ---- diff + activity

  const loadDiff = async (id: string, turn: number | null = diffTurn()) => {
    setDiff({ sessionId: id, files: [], patches: [], truncated: false, loading: true, error: null })
    void client.request("session.turns", { id }).then(
      (t: any[]) => selectedId() === id && setTurns(t),
      () => setTurns([]),
    )
    try {
      const d =
        turn === null
          ? await client.request("session.diff", { id })
          : await client.request("session.turnDiff", { id, n: turn })
      if (selectedId() !== id) return
      setDiffIndex(0)
      setDiff({
        sessionId: id,
        files: d.files,
        patches: splitPatch(d.patch),
        truncated: d.truncated,
        loading: false,
        error: null,
      })
    } catch (e: any) {
      setDiff({
        sessionId: id,
        files: [],
        patches: [],
        truncated: false,
        loading: false,
        error: e?.message ?? String(e),
      })
    }
  }
  const loadEvents = async (id: string) =>
    setEvents(await client.request("session.events", { id, limit: 60 }).catch(() => []))

  const syntax = SyntaxStyle.fromStyles(
    {
      default: { fg: RGBA.fromHex(C.text) },
      keyword: { fg: RGBA.fromHex("#ff7b72"), bold: true },
      string: { fg: RGBA.fromHex("#a5d6ff") },
      comment: { fg: RGBA.fromHex("#8b949e"), italic: true },
      number: { fg: RGBA.fromHex("#79c0ff") },
      function: { fg: RGBA.fromHex("#d2a8ff") },
      type: { fg: RGBA.fromHex("#ffa657") },
    },
    renderer.nativeScene,
  )

  // ---- actions

  const move = (delta: number) => {
    const list = ordered()
    if (!list.length) return
    const i = Math.max(
      0,
      list.findIndex((x) => x.s.id === selectedId()),
    )
    setSelectedId(list[Math.min(list.length - 1, Math.max(0, i + delta))]!.s.id)
  }

  const openExternal = (s: SessionInfo) =>
    run("open", async () => {
      let cur = s
      if (!live(cur)) cur = await client.request("session.resume", { id: s.id })
      const r = openInTerminal(cur.id, cur.title, cur.worktreePath)
      flash(`Opened ${cur.id} in ${r.terminal}${cur.attached > 1 ? ` · ${cur.attached} views attached` : ""}`)
    })

  const conflictCount = createMemo(() =>
    state.conflicts.reduce((n, r) => n + r.conflicts.length + r.baseConflicts.length, 0),
  )
  const overlapsFor = (id: string) => state.conflicts.flatMap((r) => r.overlaps.filter((o) => o.sessions.includes(id)))
  const conflictsFor = (id: string) =>
    state.conflicts.flatMap((r) => r.conflicts.filter((c) => c.a === id || c.b === id))

  // ---- new session dialog

  const [form, setForm] = createStore({
    field: 0,
    type: "general" as TaskType,
    agent: "claude" as AgentKind,
    /** "default": the agent's own. */
    model: "default",
    effort: "default",
    target: 0,
    account: "default",
    worktree: true,
    title: "",
    prompt: "",
    /** Other agents to give the same task, each in its own worktree (space on the agent row). */
    also: [] as AgentKind[],
  })
  const FIELDS = ["type", "agent", "model", "effort", "repo", "account", "worktree", "title", "prompt"] as const
  const field = (f: (typeof FIELDS)[number]) => FIELDS.indexOf(f)

  // Models and effort levels each agent takes, found once (they come from the agents themselves).
  const [models, setModels] = createStore<Partial<Record<AgentKind, AgentModels>>>({})
  const loadModels = (agent: AgentKind) => {
    if (!models[agent]) void listModels(agent).then((m) => setModels(agent, m))
  }
  const modelChoices = createMemo(() => {
    const listed = (models[form.agent]?.models ?? []).map((m) => m.id)
    return ["default", ...listed, ...(form.model !== "default" && !listed.includes(form.model) ? [form.model] : [])]
  })
  /** A model whose name carries its effort (Antigravity's gemini-…-low) takes none on top. */
  const modelSetsEffort = createMemo(
    () => models[form.agent]?.models.find((x) => x.id === form.model)?.efforts?.length === 0,
  )
  const effortChoices = createMemo(() => {
    if (!EFFORT_AGENTS.includes(form.agent) || modelSetsEffort()) return []
    const m = models[form.agent]
    const levels = m?.models.find((x) => x.id === form.model)?.efforts ?? m?.efforts ?? []
    return ["default", ...levels, ...(form.effort !== "default" && !levels.includes(form.effort) ? [form.effort] : [])]
  })
  /** "2 of 5" after the model, or that the list is still loading. */
  const modelCount = createMemo(() =>
    models[form.agent]
      ? `  ${modelChoices().indexOf(form.model) + 1} of ${modelChoices().length}`
      : "  finding models…",
  )
  /** The model's own name when the agent lists one that differs from its id, and only if it fits the row. */
  const modelLabel = createMemo(() => {
    const m = models[form.agent]?.models.find((x) => x.id === form.model)
    if (!m || m.label === m.id) return ""
    const used = 12 + 2 + m.id.length + 2 + modelCount().length
    return used + 2 + m.label.length <= FORM_INNER_W ? `  ${m.label}` : ""
  })
  /** The type's profile picks agent, model and effort; each stays changeable. */
  const applyType = (type: TaskType, agent?: AgentKind) => {
    const r = resolveTask(type, { agent })
    setForm({
      type,
      agent: r.agent,
      model: r.model ?? "default",
      effort: r.effort ?? "default",
      account: r.account ?? defaultLabel(r.agent),
    })
    loadModels(r.agent)
  }
  const accountsFor = (agent: AgentKind) =>
    agent === "shell" ? [] : state.accounts.filter((a) => a.provider === agent)
  const defaultLabel = (agent: AgentKind) => accountsFor(agent).find((a) => a.isDefault)?.label ?? "default"
  /** The provider's accounts by label, its default first; auto (the least busy) when there are several. */
  const accountChoices = createMemo(() => {
    const list = accountsFor(form.agent)
    const labels = [...list.filter((a) => a.isDefault), ...list.filter((a) => !a.isDefault)].map((a) => a.label)
    if (form.account && form.account !== "auto" && !labels.includes(form.account)) labels.push(form.account)
    return list.length > 1 ? [...labels, "auto"] : labels.length ? labels : ["default"]
  })
  const formAccount = () => accountsFor(form.agent).find((a) => a.label === form.account)
  const cycle = <T,>(list: T[], cur: T, d: number) => list[(list.indexOf(cur) + d + list.length) % list.length]!

  /**
   * Where a new agent can work: each repo of the project (in its own worktree, or its checkout),
   * and the whole project folder for work across repos. Several repos can't share one worktree,
   * so that one runs in the folder itself.
   */
  const targets = createMemo(() => {
    const list = props.project.repos.map((r) => ({
      label: r.rel === "." ? props.project.name : r.rel.replaceAll("\\", "/"),
      path: r.path,
      repo: true,
    }))
    if (!list.some((t) => samePath(t.path, props.project.path)) || list.length > 1) {
      list.push({ label: "whole project", path: props.project.path, repo: false })
    }
    return list
  })
  const target = () => targets()[Math.min(form.target, targets().length - 1)]!

  const openDialog = () => {
    void refreshAccounts()
    // Where the selected session works (its repo, or the whole project) when it is the project's,
    // else the first repo. Repos come first, so a root that is itself a repo picks the repo.
    const home = selected() ? sessionHome(selected()!) : null
    const i = home ? targets().findIndex((t) => samePath(t.path, home)) : -1
    setForm({ field: field("prompt"), target: Math.max(0, i), worktree: true, title: "", prompt: "" })
    applyType(loadSettings().defaultType)
    setDialog(true)
  }
  const submitDialog = () =>
    run("new session", async () => {
      const s: SessionInfo = await client.request("session.create", {
        agent: form.agent,
        taskType: form.type,
        model: form.model === "default" ? undefined : form.model,
        effort: form.effort === "default" || !effortChoices().length ? undefined : form.effort,
        title: form.title || undefined,
        prompt: form.prompt || undefined,
        accountId: form.agent === "shell" ? null : form.account === "auto" ? "auto" : `${form.agent}:${form.account}`,
        cwd: target().path,
        worktree: target().repo && form.worktree,
        cols: pane().cols,
        rows: pane().rows,
      })
      // The same task for each agent also chosen, with its own defaults, in its own worktree.
      const more = form.also.filter((x) => x !== form.agent && x !== "shell")
      const started = [s.id]
      for (const a of more) {
        const o: SessionInfo = await client.request("session.create", {
          agent: a,
          taskType: form.type,
          title: `${form.title || form.prompt.split("\n")[0]!.slice(0, 60) || "task"} (${a})`,
          prompt: form.prompt || undefined,
          cwd: target().path,
          worktree: true,
          cols: pane().cols,
          rows: pane().rows,
        })
        upsert(o)
        started.push(o.id)
      }
      setForm("also", [])
      setDialog(false)
      upsert(s)
      setSelectedId(s.id)
      setView("terminal")
      flash(
        more.length
          ? `Started ${started.join(", ")}: the same task, each in its own worktree`
          : `Started ${s.id} in ${s.branch ?? s.worktreePath}`,
      )
    })

  // ---- keyboard

  useKeyboard((key) => {
    if (mode() === "terminal") {
      if (isDetachKey(key)) {
        leaveTerminal()
        key.stopPropagation()
      }
      return // everything else goes to the agent
    }

    if (switching() || prefsFor() || picking()) return // the switch, settings and pick dialogs read the keys
    // Ctrl+K: any session, in any project, by what it's called, its branch, agent, project or PR.
    if (key.ctrl && key.name === "k" && !dialog()) {
      const all = [...state.sessions].sort(
        (x, y) => (y.lastActivityAt ?? y.updatedAt) - (x.lastActivityAt ?? x.updatedAt),
      )
      const pr = (s: SessionInfo) =>
        (s.meta.pr as { snapshot?: { number: number } | null } | undefined)?.snapshot?.number
      return setPicking({
        title: "Find a session",
        empty: "No session matches.",
        items: all.map((s) => ({
          label: s.title,
          hint: [s.agent, path.basename(sessionHome(s) ?? ""), s.branch, pr(s) ? `#${pr(s)}` : null, s.id]
            .filter(Boolean)
            .join(" · "),
          words: `${s.worktreePath} ${s.status}`,
          fg: AGENT_COLOR[s.agent],
        })),
        pick: (i) => {
          const s = all[i]!
          setPicking(null)
          if (!visibleSessions().some((x) => x.id === s.id)) setScope("all")
          setSelectedId(s.id)
        },
      })
    }
    if (dialog()) {
      const f = FIELDS[form.field]
      if (key.name === "escape") setDialog(false)
      else if (key.name === "tab") setForm("field", (form.field + (key.shift ? FIELDS.length - 1 : 1)) % FIELDS.length)
      else if (key.name === "return") submitDialog()
      else if (f === "type" && (key.name === "left" || key.name === "right")) {
        applyType(
          cycle(
            TASK_TYPES.map((t) => t.id),
            form.type,
            key.name === "left" ? -1 : 1,
          ),
        )
      } else if (f === "agent" && key.name === "space" && form.agent !== "shell") {
        setForm("also", (l) => (l.includes(form.agent) ? l.filter((x) => x !== form.agent) : [...l, form.agent]))
      } else if (f === "agent" && (key.name === "left" || key.name === "right")) {
        applyType(form.type, cycle(AGENTS, form.agent, key.name === "left" ? -1 : 1))
      } else if (f === "model" && (key.name === "left" || key.name === "right")) {
        setForm("model", cycle(modelChoices(), form.model, key.name === "left" ? -1 : 1))
        // An effort the new model doesn't take goes back to the default.
        if (!effortChoices().includes(form.effort)) setForm("effort", "default")
      } else if (f === "effort" && effortChoices().length && (key.name === "left" || key.name === "right")) {
        setForm("effort", cycle(effortChoices(), form.effort, key.name === "left" ? -1 : 1))
      } else if (f === "repo" && (key.name === "left" || key.name === "right")) {
        setForm("target", (form.target + (key.name === "left" ? targets().length - 1 : 1)) % targets().length)
      } else if (f === "account" && (key.name === "left" || key.name === "right")) {
        setForm("account", cycle(accountChoices(), form.account, key.name === "left" ? -1 : 1))
      } else if (f === "worktree" && (key.name === "space" || key.name === "left" || key.name === "right"))
        setForm("worktree", (w) => !w)
      else return
      key.stopPropagation()
      return
    }

    // Navigation mode owns the keyboard: no key may also reach a renderable that gains focus
    // during this handler (e.g. the dialog's prompt input opened by "n").
    key.stopPropagation()
    key.preventDefault()
    const s = selected()
    if (
      key.name !== "x" &&
      key.name !== "h" &&
      !(key.name === "m" && !key.shift) &&
      !(key.name === "a" && key.shift) &&
      !(key.name === "c" && key.shift)
    )
      setConfirm(null)
    if (key.sequence === "<" || key.sequence === ">") return resizeSidebar(side() + (key.sequence === ">" ? 4 : -4))
    // !: one of the project's scripts, run in this session's worktree.
    if (key.sequence === "!" && s) {
      return void run("scripts", async () => {
        const r = await client.request("script.list", { id: s.id })
        const names = Object.keys(r.scripts)
        if (!names.length) return flash('No [scripts] in arco.toml. Add some: [scripts] dev = "bun run dev"', true)
        setPicking({
          title: `Run in ${s.id}'s worktree`,
          empty: "No script matches.",
          items: names.map((n) => ({ label: n, hint: r.scripts[n] })),
          pick: (i) => {
            setPicking(null)
            void run("script", async () => {
              const o: SessionInfo = await client.request("script.run", {
                id: s.id,
                name: names[i],
                cols: pane().cols,
                rows: pane().rows,
              })
              upsert(o)
              setSelectedId(o.id)
              setView("terminal")
              flash(`${names[i]} runs in ${o.id}`)
            })
          },
        })
      })
    }
    // { }: one turn's changes, stepping back and forward; past either end, every change again.
    if (view() === "diff" && s && (key.sequence === "{" || key.sequence === "}")) {
      const ns = turns()
        .filter((t) => t.files !== null)
        .map((t) => t.n)
      if (!ns.length) return flash(`${s.id} has no turns to step through yet.`)
      const cur = diffTurn()
      const next =
        key.sequence === "}"
          ? cur === null
            ? ns[0]!
            : (ns.find((n) => n > cur) ?? null)
          : cur === null
            ? ns.at(-1)!
            : (ns.filter((n) => n < cur).at(-1) ?? null)
      setDiffTurn(next)
      return void loadDiff(s.id, next)
    }
    switch (key.name) {
      case "q":
        props.quit()
        return
      case "c":
        if (key.ctrl) return props.quit()
        // C: the worktrees of finished work, removed once it's said which.
        if (key.shift) {
          if (confirm() !== "\u0000clean") {
            return void run("clean up", async () => {
              const r = await client.request("clean", { dryRun: true })
              if (!r.go.length)
                return flash(
                  `Nothing finished to clean up${r.keep.length ? `; ${r.keep.length} finished with uncommitted changes stay` : ""}.`,
                )
              setConfirm("\u0000clean")
              const mb = Math.round(r.bytes / 1e6)
              flash(
                `C again removes ${r.go.length} finished ${r.go.length === 1 ? "worktree" : "worktrees"} (${mb} MB): ${r.go.map((g: any) => g.id).join(", ")}${r.keep.length ? `; ${r.keep.length} with uncommitted changes stay` : ""}`,
              )
            })
          }
          setConfirm(null)
          return void run("clean up", async () => {
            const r = await client.request("clean", {})
            flash(
              `Removed ${r.go.length} finished ${r.go.length === 1 ? "worktree" : "worktrees"} (${Math.round(r.bytes / 1e6)} MB)`,
            )
          })
        }
        void run("conflicts", () => client.request("conflicts.scan", {})).then(() => flash("Conflict scan finished"))
        return
      case "down":
      case "j":
        return move(1)
      case "up":
      case "k":
        return move(-1)
      case "n":
        return openDialog()
      case "f":
        setScope((v) => (v === "all" ? "project" : "all"))
        return flash(scope() === "project" ? `Showing ${props.project.name} only` : "Showing every project")
      case "escape":
        return props.back()
      case "tab":
        return setView((v) => (v === "terminal" ? "diff" : v === "diff" ? "activity" : "terminal"))
      case "1":
        return setView("terminal")
      case "2":
        return setView("diff")
      case "3":
        return setView("activity")
    }
    if (!s) return
    switch (key.name) {
      case "return":
      case "i":
        if (view() !== "terminal") setView("terminal")
        setTimeout(enterTerminal, 50)
        return
      case "o":
        return void openExternal(s)
      case "r":
        // Held by its usage limit with a known reset: R has it go on then (or not).
        if (key.shift && limitKnown(s)) {
          const on = !s.meta.resumeAtReset
          return void run(on ? "resume at reset" : "cancel the resume", async () => {
            const v: SessionInfo = await client.request("session.resumeAtReset", { id: s.id, on })
            upsert(v)
            const r = v.meta.limitReset as { at: number } | null
            flash(
              on && r
                ? `${s.id} goes on at ${clockAt(r.at + 60_000)}, a minute after its limit resets · R cancels`
                : `${s.id} won't go on by itself · R schedules it again`,
            )
          })
        }
        if (key.shift)
          return void run("resume", async () => upsert(await client.request("session.resume", { id: s.id })))
        return void run("review", async () => {
          const rv: SessionInfo = await client.request("session.review", { id: s.id, agent: "auto" })
          upsert(rv)
          flash(`${rv.agent} is reviewing ${s.id} in ${rv.id}`)
        })
      case "a":
        if (key.shift) {
          if (s.kind !== "external") return flash(`${s.id} already runs in arco.`)
          const force = confirm() === `adopt:${s.id}`
          setConfirm(null)
          return void client.request("session.adopt", { id: s.id, force, cols: pane().cols, rows: pane().rows }).then(
            (adopted: SessionInfo) => {
              upsert(adopted)
              setSelectedId(adopted.id)
              setView("terminal")
              flash(`Continuing "${s.title}" in arco as ${adopted.id}`)
            },
            (e: any) => {
              if (e?.reason !== "still_active") return flash(`adopt: ${e?.message ?? e}`, true)
              setConfirm(`adopt:${s.id}`)
              flash(
                `${s.id} still looks active ${s.meta.where ? `in ${s.meta.where}` : "elsewhere"}. Close it there, or press A again to adopt anyway.`,
                true,
              )
            },
          )
        }
        return void run("apply review", async () => {
          const reviewId = s.kind === "review" ? s.id : (s.meta.reviewReadyId as string | undefined)
          if (!reviewId) throw new Error("No finished review for this session yet")
          await client.request("review.apply", { id: reviewId })
          flash("Review sent to the author")
        })
      case "m":
        if (s.kind === "external" || !s.branch) return flash(`${s.id} has no arco branch to merge.`)
        if (key.shift) {
          return void run("sync", async () => {
            const r: any = await client.request("session.sync", { id: s.id })
            if (r.status === "conflict")
              flash(
                `Conflicts in ${r.files.join(", ")}: ${r.sentToAgent ? "sent to the agent to resolve" : `resolve them in ${s.id} (R resumes it)`}`,
                true,
              )
            else
              flash(
                r.status === "merged"
                  ? `Brought ${s.baseRef} into ${s.id}`
                  : `${s.id} already has everything from ${s.baseRef}`,
              )
          })
        }
        if (confirm() !== `merge:${s.id}`) {
          setConfirm(`merge:${s.id}`)
          return flash(
            `Press m again to merge ${s.branch} into ${s.baseRef ?? "its base"} (uncommitted work is committed first).`,
          )
        }
        setConfirm(null)
        return void run("merge", async () => {
          const r: any = await client.request("session.merge", { id: s.id })
          if (r.status === "conflict")
            flash(
              `${s.id} conflicts with ${r.target} in ${r.files.join(", ")}; nothing changed. M brings ${r.target} in for the agent to resolve.`,
              true,
            )
          else
            flash(
              r.status === "merged"
                ? `Merged ${s.id} into ${r.target}${r.fastForward ? " (fast-forward)" : ""}`
                : `${s.id} is already in ${r.target}`,
            )
        })
      case "h":
        if (s.kind !== "task") return flash(`Only task sessions can be handed off; ${s.id} is a ${s.kind} session.`)
        if (confirm() !== `handoff:${s.id}`) {
          setConfirm(`handoff:${s.id}`)
          return flash(`Press h again to stop ${s.id} and continue its task with another agent in the same worktree.`)
        }
        setConfirm(null)
        return void run("handoff", async () => {
          const next: SessionInfo = await client.request("session.handoff", { id: s.id, agent: "auto" })
          upsert(next)
          setSelectedId(next.id)
          flash(`${next.agent} continues ${s.id} as ${next.id}`)
        })
      case "w":
        if (s.kind === "external") return flash(`arco didn't start ${s.id}; A adopts it, then w switches it.`, true)
        if (s.kind === "login" || s.agent === "shell") return flash(`${s.id} has no account or model to switch.`, true)
        void refreshAccounts()
        return setSwitching(s.id)
      case "e":
        if (s.kind === "external")
          return flash(`arco didn't start ${s.id}; A adopts it, then e sets what it does.`, true)
        if (s.kind === "login") return flash(`${s.id} is a sign-in; it has no settings.`, true)
        return setPrefsFor(s.id)
      case "d":
        return void run("done", async () => upsert(await client.request("session.done", { id: s.id, done: !s.done })))
      case "s":
        return void run("stop", () => client.request("session.stop", { id: s.id }))
      case "g":
        if (view() === "diff") void loadDiff(s.id)
        if (view() === "activity") void loadEvents(s.id)
        return
      case "]":
        return setDiffIndex((i) => Math.min((diff()?.patches.length ?? 1) - 1, i + 1))
      case "[":
        return setDiffIndex((i) => Math.max(0, i - 1))
      case "z": {
        if (isSnoozed(s))
          return void run("snooze", async () =>
            upsert(await client.request("session.snooze", { id: s.id, until: null })),
          )
        // z: an hour; Z: until the next 9 in the morning.
        const until = key.shift
          ? (resetFromText("resets 9am")?.at ?? Date.now() + 12 * 3_600_000)
          : Date.now() + 3_600_000
        return void run("snooze", async () => {
          upsert(await client.request("session.snooze", { id: s.id, until }))
          flash(
            `${s.id} is snoozed until ${new Date(until).toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" })}; it wakes early if it needs you · z brings it back`,
          )
        })
      }
      case "x":
        if (confirm() !== s.id) {
          setConfirm(s.id)
          flash(`Press x again to remove ${s.id} and its worktree (the branch is kept).`)
          return
        }
        setConfirm(null)
        return void run("remove", async () => {
          await client.request("session.remove", { id: s.id, worktree: true, deleteBranch: false })
          flash(`Removed ${s.id}`)
        })
    }
  })

  // ---- render

  const counts = createMemo(() => sessionCounts(visibleSessions()))
  /** Text columns of a session row: the sidebar less its border and the row's padding. */
  const rowW = () => side() - 4

  /** Its pull request at a glance: #12 ✓ passing, ✗ a check failed, ! conflicts, … running. */
  const prBadge = (s: SessionInfo): { text: string; fg: string } | null => {
    const snap = (
      s.meta.pr as
        | { snapshot?: { number: number; state: string; mergeable: string; checks: Record<string, string> } | null }
        | undefined
    )?.snapshot
    if (!snap) return null
    if (snap.state === "MERGED") return { text: `#${snap.number} merged`, fg: C.purple }
    if (snap.state === "CLOSED") return { text: `#${snap.number} closed`, fg: C.faint }
    const c = Object.values(snap.checks)
    if (snap.mergeable === "CONFLICTING") return { text: `#${snap.number} ${icon("alert")}`, fg: C.yellow }
    if (c.some((x) => x === "failed")) return { text: `#${snap.number} ${icon("cross")}`, fg: C.red }
    if (c.length && c.every((x) => x === "passed")) return { text: `#${snap.number} ${icon("check")}`, fg: C.green }
    return { text: `#${snap.number}${c.length ? " …" : ""}`, fg: C.dim }
  }
  const SessionRow = (p: { s: SessionInfo; depth: number }) => {
    const look = () => statusLook(p.s, tick())
    const isSel = () => p.s.id === selectedId()
    const changed = () => p.s.meta.changed as { files: number; plus: number; minus: number } | undefined
    const acct = () => (p.s.accountId && !p.s.accountId.endsWith(":default") ? `@${p.s.accountId.split(":")[1]}` : "")
    const flag = (): IconName | null =>
      conflictsFor(p.s.id).length ? "cross" : overlapsFor(p.s.id).length ? "alert" : null
    return (
      <box
        flexDirection="column"
        flexShrink={0}
        backgroundColor={isSel() ? C.selection : undefined}
        paddingLeft={1 + p.depth * 2}
        paddingRight={1}
      >
        {/* One line each: what doesn't fit is cut at the edge, never wrapped under the row. */}
        <text wrapMode="none">
          <span style={{ fg: look().color }}>{look().glyph + " "}</span>
          <span style={{ fg: C.text }}>
            {((p.depth ? "↳ " : "") + p.s.title).slice(0, Math.max(1, rowW() - p.depth * 2 - 2))}
          </span>
        </text>
        <text wrapMode="none">
          <span style={{ fg: AGENT_COLOR[p.s.agent] }}>{"  " + p.s.agent + acct()}</span>
          <Show when={p.s.kind === "external"}>
            <span style={{ fg: C.dim }}>{` ${lead("external")}${String(p.s.meta.where ?? "outside")}`}</span>
          </Show>
          <Show when={p.s.meta.role}>
            <span style={{ fg: C.purple }}>{` ${p.s.meta.role === "build" ? "build" : "research"}`}</span>
          </Show>
          <span style={{ fg: C.dim }}>{` ${look().label}`}</span>
          <Show when={changed()}>
            <span style={{ fg: C.green }}>{` +${changed()!.plus}`}</span>
            <span style={{ fg: C.red }}>{` -${changed()!.minus}`}</span>
          </Show>
          <Show when={p.s.attached > 0}>
            <span style={{ fg: C.purple }}>{` ${icon("views")}${p.s.attached}`}</span>
          </Show>
          <Show when={flag()}>
            <span style={{ fg: flag() === "cross" ? C.red : C.yellow }}>{` ${icon(flag()!)}`}</span>
          </Show>
          <Show when={Array.isArray(p.s.meta.queue) && (p.s.meta.queue as unknown[]).length}>
            <span style={{ fg: C.accent }}>{` +${(p.s.meta.queue as unknown[]).length} queued`}</span>
          </Show>
          <Show when={prBadge(p.s)}>
            <span style={{ fg: prBadge(p.s)!.fg }}>{` ${prBadge(p.s)!.text}`}</span>
          </Show>
          <Show when={p.s.meta.reviewReadyId || p.s.meta.reviewReady}>
            <span
              style={{ fg: C.accent }}
            >{` ${lead("review")}review:${(p.s.meta.reviewVerdict ?? p.s.meta.verdict ?? "ready") as string}`}</span>
          </Show>
        </text>
      </box>
    )
  }

  // ---- header: arco, the project, its views; the project's folder and what its agents are doing

  const viewTab = (v: (typeof VIEWS)[number], i: number) => ` ${i + 1} ${lead(v.icon)}${v.label} `
  const countSegs = (): Seg[] => {
    const c = counts()
    const n = conflictCount()
    return [
      { text: `${c.working} working  `, fg: C.cyan },
      { text: `${c.waiting} waiting  `, fg: C.yellow },
      ...(c.attention ? [{ text: `${c.attention} need you  `, fg: C.red }] : []),
      { text: `${c.done} done`, fg: C.green },
      ...(n ? [{ text: `  ${lead("cross")}${n} conflict${n > 1 ? "s" : ""}`, fg: C.red }] : []),
    ]
  }
  /** The project's folder, shortened to the room the header leaves; left out when there's too little. */
  const headerPath = () => {
    const left = 4 + 2 + props.project.name.length + 3 + VIEWS.reduce((n, v, i) => n + viewTab(v, i).length, 0)
    const room = dims().width - 2 - left - countSegs().reduce((n, s) => n + s.text.length, 0) - 4
    return room >= 12 ? shortPath(props.project.path, room) : ""
  }
  const Header = () => (
    <box flexDirection="row" height={1} flexShrink={0} backgroundColor={C.panelAlt} paddingLeft={1} paddingRight={1}>
      <text wrapMode="none">
        <b>
          <span style={{ fg: C.accent }}>arco code</span>
        </b>
        <span style={{ fg: C.text }}>{`  ${props.project.name}`}</span>
        <span>{"   "}</span>
        <For each={VIEWS}>
          {(v, i) => (
            <span style={{ fg: view() === v.id ? C.bg : C.dim, bg: view() === v.id ? C.accent : undefined }}>
              {viewTab(v, i())}
            </span>
          )}
        </For>
      </text>
      <box flexGrow={1} />
      <text wrapMode="none">
        <span style={{ fg: C.faint }}>{headerPath() ? headerPath() + "  " : ""}</span>
        <For each={countSegs()}>{(s) => <span style={{ fg: s.fg }}>{s.text}</span>}</For>
      </text>
    </box>
  )

  // ---- sidebar: the sessions card, and the overlaps card when agents share files

  const overlapItems = createMemo(() => {
    const w = side() - 4
    const items: { glyph: string; color: string; text: string; note: string }[] = []
    for (const sh of state.conflicts.flatMap((r) => r.shared ?? []).slice(0, 3)) {
      items.push({
        glyph: icon("alert"),
        color: C.red,
        text: `${sh.sessions.length} agents, one checkout`,
        note: ` ${repoLabel(sh.path)}`,
      })
    }
    for (const o of state.conflicts.flatMap((r) => r.overlaps).slice(0, 6)) {
      const hard = state.conflicts.some((r) => r.conflicts.some((c) => c.files.includes(o.path)))
      const note = ` ${o.sessions.join(",")}`
      const room = Math.max(4, w - 2 - note.length)
      items.push({
        glyph: icon(hard ? "cross" : "alert"),
        color: hard ? C.red : C.yellow,
        text: o.path.length > room ? "…" + o.path.slice(-(room - 1)) : o.path,
        note,
      })
    }
    for (const b of state.conflicts.flatMap((r) => r.baseConflicts).slice(0, 3)) {
      items.push({
        glyph: icon("cross"),
        color: C.red,
        text: `${b.session} vs ${b.baseRef}`,
        note: `: ${b.files.length} file(s)`,
      })
    }
    return items
  })
  const Sidebar = () => (
    <box width={side()} flexShrink={0} flexDirection="column">
      <Card
        title={`Sessions · ${ordered().length}${scope() === "all" ? " · every project" : ""}`}
        icon="sessions"
        hint="n new"
        width={side()}
        grow
        pad={0}
      >
        <scrollbox flexGrow={1}>
          <Show when={ordered().length === 0}>
            <box paddingLeft={1} paddingRight={1} flexDirection="column" flexShrink={0}>
              <text fg={C.dim}>{`No agents in ${props.project.name} yet.`}</text>
              <text fg={C.dim}>{"Press n to start one in"}</text>
              <text fg={C.dim}>{props.project.repos.length > 1 ? "any of its repos." : "its own worktree."}</text>
            </box>
          </Show>
          <For each={grouped()}>
            {(g) => (
              <box flexDirection="column" flexShrink={0}>
                <text wrapMode="none">
                  <span style={{ fg: inProject(g.path) ? C.accent : C.purple }}>
                    {" " + fit(lead("group") + repoLabel(g.path), rowW() - 3)}
                  </span>
                  <span style={{ fg: C.faint }}>{right(String(g.rows.length), 3) + " "}</span>
                </text>
                <For each={g.rows}>{(row) => <SessionRow s={row.s} depth={row.depth} />}</For>
              </box>
            )}
          </For>
        </scrollbox>
      </Card>
      <Show when={overlapItems().length}>
        <Card title={`Overlaps · ${overlapItems().length}`} icon="alert" width={side()}>
          <For each={overlapItems().slice(0, 8)}>
            {(o) => (
              <text wrapMode="none">
                <span style={{ fg: o.color }}>{o.glyph + " "}</span>
                <span style={{ fg: C.text }}>{o.text}</span>
                <span style={{ fg: C.dim }}>{o.note}</span>
              </text>
            )}
          </For>
        </Card>
      </Show>
    </box>
  )

  // ---- main: the selected session in a card, its top edge saying which it is

  const identity = (): Seg[] => {
    const s = selected()
    if (!s)
      return [{ text: ordered().length ? "no session selected" : `no agents in ${props.project.name} yet`, fg: C.dim }]
    const extra = [
      s.meta.role && `${s.meta.role} sub-agent of ${s.parentId}`,
      s.meta.taskType,
      s.meta.model,
      s.meta.effort,
    ]
      .filter(Boolean)
      .join(" · ")
    const where = s.branch ? `${lead("branch")}${s.branch}` : s.kind === "review" ? "review snapshot" : ""
    return [
      { text: s.title, fg: C.text },
      { text: `  ${ADAPTERS[s.agent].label}`, fg: AGENT_COLOR[s.agent] ?? C.text },
      ...(extra ? [{ text: ` · ${extra}`, fg: C.faint }] : []),
      ...(where ? [{ text: `  ${where}`, fg: C.dim }] : []),
      { text: `  ${s.id}`, fg: C.faint },
    ]
  }
  const badge = (): Seg[] => (mode() === "terminal" ? [{ text: " TYPING ", fg: C.bg, bg: C.green }] : [])
  const mainHint = () => {
    const s = selected()
    if (view() === "diff")
      return `[ ] file  { } turn${diffTurn() === null ? "" : ` (${diffTurn()} of ${turns().at(-1)?.n ?? "?"})`}  g refresh`
    if (view() === "activity") return "g refresh"
    if (mode() === "terminal") return "Ctrl+] back to the dashboard"
    if (!s) return "n new"
    if (s.kind === "external") return "A adopt into arco"
    if (live(s) && limitKnown(s)) return `⏎ type into it  ${resumeKey()}`
    return live(s) ? "⏎ type into it" : "R resume"
  }
  /** A section inside the main card: its title, a note, and a rule to the card's edge. */
  const Section = (p: { icon: IconName; title: string; note?: string }) => {
    const text = () => `${lead(p.icon)}${p.title}`
    const rule = () => Math.max(2, mainW() - 4 - text().length - (p.note ? p.note.length + 2 : 0) - 1)
    return (
      <text flexShrink={0} wrapMode="none">
        <span style={{ fg: C.text }}>{text()}</span>
        <span style={{ fg: C.faint }}>{p.note ? `  ${p.note}` : ""}</span>
        <span style={{ fg: C.border }}>{" " + "─".repeat(rule())}</span>
      </text>
    )
  }

  const Main = () => (
    <FramedCard
      width={mainW()}
      title={identity()}
      right={badge()}
      hint={mainHint()}
      accent={mode() === "terminal"}
      grow
      pad={0}
    >
      <Show when={view() === "terminal"}>
        <Show when={selected()?.kind === "external"}>
          <box flexDirection="column" paddingLeft={1} paddingRight={1} flexShrink={0}>
            <text
              fg={C.text}
            >{`${ADAPTERS[selected()!.agent].label} is running ${selected()!.meta.where ? `in ${selected()!.meta.where}` : "outside arco"}.`}</text>
            <text fg={C.dim}>{`folder   ${String(selected()!.meta.cwd ?? selected()!.worktreePath)}`}</text>
            <text
              fg={C.dim}
            >{`status   ${statusLook(selected()!, 0).label}, last activity ${ago(selected()!.lastActivityAt)} ago (from its session records)`}</text>
            <text fg={C.dim}> </text>
            <text fg={C.dim}>arco didn't start this agent, so its terminal stays in that window.</text>
            <text fg={C.dim}>Its changes (2 diff) and conflicts with other agents are tracked here.</text>
            <text fg={C.dim}> </text>
            <text fg={C.accent}>
              {"A  adopt: continue this conversation in an arco terminal (close it there first)"}
            </text>
          </box>
        </Show>
        <Show when={!selected()}>
          <box flexDirection="column" paddingLeft={1} flexShrink={0}>
            <text fg={C.dim}>
              {ordered().length ? "Choose a session on the left (↑↓)." : "Press n to start an agent."}
            </text>
          </box>
        </Show>
        <box
          ref={(r: BoxRenderable) => (host = r)}
          flexGrow={1}
          overflow="hidden"
          backgroundColor={C.bg}
          paddingLeft={1}
          paddingRight={1}
        />
      </Show>

      <Show when={view() === "diff"}>
        <box flexDirection="row" flexGrow={1}>
          <box
            width={FILES_W}
            flexShrink={0}
            flexDirection="column"
            border={["right"]}
            borderColor={C.border}
            paddingLeft={1}
          >
            <Show when={diff()?.loading}>
              <text fg={C.dim}>Loading diff…</text>
            </Show>
            <Show when={diff()?.error}>
              <text fg={C.red}>{diff()!.error!}</text>
            </Show>
            <Show when={diff() && !diff()!.loading && !diff()!.error && diff()!.files.length === 0}>
              <text fg={C.dim}>No changes yet.</text>
            </Show>
            <For each={diff()?.files ?? []}>
              {(f) => {
                const idx = () => (diff()?.patches ?? []).findIndex((p) => p.path === f.path)
                const stat = ` +${f.additions ?? "?"} -${f.deletions ?? "?"}`
                const name = () => {
                  const room = Math.max(4, FILES_W - 2 - 4 - fileLead(f.path).length - stat.length)
                  return f.path.length > room ? "…" + f.path.slice(-(room - 1)) : f.path
                }
                return (
                  <text wrapMode="none">
                    <span style={{ fg: idx() === diffIndex() ? C.accent : C.dim }}>
                      {idx() === diffIndex() ? "▸ " : "  "}
                    </span>
                    <span style={{ fg: f.status === "A" ? C.green : f.status === "D" ? C.red : C.yellow }}>
                      {f.status + " "}
                    </span>
                    <span style={{ fg: C.dim }}>{fileLead(f.path)}</span>
                    <span style={{ fg: C.text }}>{name()}</span>
                    <span style={{ fg: C.green }}>{` +${f.additions ?? "?"}`}</span>
                    <span style={{ fg: C.red }}>{` -${f.deletions ?? "?"}`}</span>
                  </text>
                )
              }}
            </For>
            <Show when={diff()?.truncated}>
              <text fg={C.yellow}>patch truncated at 512 KiB</text>
            </Show>
          </box>
          <box flexGrow={1} overflow="hidden">
            <Show when={diff()?.patches[diffIndex()]}>
              <diff
                diff={diff()!.patches[diffIndex()]!.patch}
                view="unified"
                filetype={filetypeOf(diff()!.patches[diffIndex()]!.path)}
                syntaxStyle={syntax}
                showLineNumbers={true}
                addedBg="#12261e"
                removedBg="#2d1517"
                addedSignColor={C.green}
                removedSignColor={C.red}
                lineNumberFg={C.faint}
                width="100%"
                height="100%"
              />
            </Show>
          </box>
        </box>
      </Show>

      <Show when={view() === "activity"}>
        <scrollbox flexGrow={1}>
          <box flexDirection="column" paddingLeft={1} paddingRight={1} flexShrink={0}>
            <Show when={selected()} fallback={<text fg={C.dim}>No session selected.</text>}>
              {(() => {
                const s = selected()!
                const rows: [string, string][] = [
                  ["status", `${statusLook(s, 0).label}  (status source: ${String(s.meta.statusSource ?? "?")})`],
                  ["agent", `${ADAPTERS[s.agent].label}${s.accountId ? `  account ${s.accountId}` : ""}`],
                  ["worktree", s.worktreePath],
                  ["branch", `${s.branch ?? "-"}  (base ${s.baseRef ?? "-"})`],
                  ["agent session", s.agentSessionId ?? "unknown"],
                  ["process", s.pid ? `pid ${s.pid}` : s.exitCode !== null ? `exited ${s.exitCode}` : "-"],
                  ["views attached", String(s.attached)],
                  ["last activity", s.lastActivityAt ? `${ago(s.lastActivityAt)} ago` : "-"],
                ]
                const u = summarizeUsage([s]).sessions[0]
                // Usage in columns: labels on the left, numbers right-aligned in one column, a
                // meter per plan-limit window.
                const NUM = 9
                const tokenRows: [string, number][] = u?.tokens
                  ? (
                      [
                        ["input", u.tokens.input],
                        ["output", u.tokens.output],
                        ["cache read", u.tokens.cacheRead],
                        ["cache write", u.tokens.cacheWrite],
                        ["reasoning", u.tokens.reasoning],
                      ] as [string, number][]
                    ).filter(([k, n]) => n > 0 || k === "input" || k === "output")
                  : []
                const lower = u && u.withTokens < u.sessions ? "≥" : ""
                const cost =
                  u?.costUSD === null || !u
                    ? "unknown"
                    : `${u.costSource === "estimated" ? "~" : ""}$${u.costUSD.toFixed(2)}`
                const costNote =
                  !u || u.costUSD === null
                    ? `${ADAPTERS[s.agent].label} doesn't record it`
                    : u.costSource === "estimated"
                      ? "estimated at API prices"
                      : u.costSource
                const limitsHead = u?.limits
                  ? [u.limitsSource, u.limitsAt ? `${ago(u.limitsAt)} ago` : "", u.plan ? `${u.plan} plan` : ""]
                      .filter(Boolean)
                      .join(" · ")
                  : ""
                const meterW = Math.max(10, Math.min(24, pane().cols - 16 - NUM - 24))
                return (
                  // Never squeezed by the events below (shrunk one-line rows round to zero height).
                  <box flexDirection="column" flexShrink={0}>
                    <Section icon="sessions" title="Session" />
                    <For each={rows}>
                      {([k, v]) => (
                        <text flexShrink={0} wrapMode="none">
                          <span style={{ fg: C.dim }}>{k.padEnd(16)}</span>
                          <span style={{ fg: C.text }}>{v}</span>
                        </text>
                      )}
                    </For>
                    <Show when={s.prompt}>
                      <text
                        fg={C.dim}
                        wrapMode="none"
                      >{`prompt          ${s.prompt!.split("\n")[0]!.slice(0, pane().cols - 20)}`}</text>
                    </Show>
                    <Show when={u}>
                      <text flexShrink={0}> </text>
                      <Section icon="activity" title="Usage" note={u!.tokens ? u!.tokensSource : ""} />
                      <text flexShrink={0} wrapMode="none">
                        <span style={{ fg: C.dim }}>{"model".padEnd(16)}</span>
                        <span style={{ fg: C.text }}>{u!.models.join(", ") || String(s.meta.model ?? "unknown")}</span>
                      </text>
                      <Show
                        when={tokenRows.length}
                        fallback={
                          <text flexShrink={0} wrapMode="none">
                            <span style={{ fg: C.dim }}>{"tokens".padEnd(16)}</span>
                            <span style={{ fg: C.faint }}>{"unknown (no usage records yet)"}</span>
                          </text>
                        }
                      >
                        <For each={tokenRows}>
                          {([k, n]) => (
                            <text flexShrink={0} wrapMode="none">
                              <span style={{ fg: C.dim }}>{k.padEnd(16)}</span>
                              <span style={{ fg: C.text }}>{(lower + formatCount(n)).padStart(NUM)}</span>
                            </text>
                          )}
                        </For>
                      </Show>
                      <text flexShrink={0} wrapMode="none">
                        <span style={{ fg: C.dim }}>{"cost".padEnd(16)}</span>
                        <span style={{ fg: u!.costUSD === null ? C.faint : C.text }}>{cost.padStart(NUM)}</span>
                        <span style={{ fg: C.faint }}>{`   ${costNote}`}</span>
                      </text>
                      <text flexShrink={0}> </text>
                      <Section icon="limits" title="Plan limits" note={limitsHead} />
                      <Show
                        when={u!.limits?.length}
                        fallback={
                          <text
                            flexShrink={0}
                            fg={C.faint}
                            wrapMode="none"
                          >{`not reported by ${ADAPTERS[s.agent].label}`}</text>
                        }
                      >
                        <For each={limitRows(u!.limits, meterW)}>
                          {(l) => (
                            <text flexShrink={0} wrapMode="none">
                              <span style={{ fg: C.dim }}>{l.name.padEnd(16)}</span>
                              <Show when={l.bar} fallback={<span style={{ fg: C.border }}>{"░".repeat(meterW)}</span>}>
                                <span style={{ fg: l.bar!.color }}>{l.bar!.fill}</span>
                                <span style={{ fg: C.border }}>{l.bar!.track}</span>
                              </Show>
                              <span style={{ fg: l.bar ? C.text : C.faint }}>{`  ${l.used.padStart(NUM)}`}</span>
                              <span style={{ fg: C.faint }}>{`   ${l.reset}`}</span>
                            </text>
                          )}
                        </For>
                      </Show>
                    </Show>
                  </box>
                )
              })()}
            </Show>
            <text flexShrink={0}> </text>
            <Section icon="events" title="Events" note={events().length ? String(events().length) : "none yet"} />
            <For each={events()}>
              {(e) => (
                <text flexShrink={0} wrapMode="none">
                  <span style={{ fg: C.faint }}>{new Date(e.ts).toLocaleTimeString() + "  "}</span>
                  <span style={{ fg: C.text }}>{e.type}</span>
                  <span style={{ fg: C.dim }}>
                    {"  " + JSON.stringify(e.data).slice(0, Math.max(0, pane().cols - 30))}
                  </span>
                </text>
              )}
            </For>
          </box>
        </scrollbox>
      </Show>
    </FramedCard>
  )

  // ---- footer: the keys that fit, most useful first, back and quit always

  const keys = (): string[] => {
    const scopeKey = scope() === "all" ? `f ${props.project.name} only` : "f all projects"
    if (dialog()) return ["tab next field", "←/→ change", "⏎ start", "esc cancel"]
    if (switching()) return ["↑↓ field", "←/→ change", "⏎ switch", "esc cancel"]
    if (prefsFor()) return ["↑↓ setting", "←/→ change", "esc close"]
    if (picking()) return ["type to filter", "↑↓ choose", "⏎ pick", "esc close"]
    if (selected()?.kind === "external")
      return ["A adopt into arco", "↑↓ choose", "2 diff", "r review", "n new", scopeKey, "esc projects", "q quit"]
    return [
      "↑↓ choose",
      "⏎ type",
      "n new",
      "1 2 3 views",
      "w switch account/model",
      "e settings",
      "ctrl+k find",
      "! scripts",
      "r review",
      "a apply",
      "m merge",
      "M sync",
      "h hand off",
      "o open",
      "d done",
      "z snooze",
      "s stop",
      resumeKey(),
      "x remove",
      "C clean up",
      scopeKey,
      "< > sidebar",
      "esc projects",
      "q quit",
    ]
  }
  const footer = () =>
    mode() === "terminal"
      ? "typing into the agent · Ctrl+] back to the dashboard"
      : fitKeys(keys(), dims().width - 2, dialog() ? 1 : 2)

  return (
    <box flexDirection="column" width="100%" height="100%" backgroundColor={C.bg}>
      <Header />
      <box flexDirection="row" flexGrow={1}>
        <Sidebar />
        {/* The column between the cards is the sidebar's edge: drag it to resize. */}
        <box
          width={1}
          flexShrink={0}
          backgroundColor={dragging() ? C.accent : C.bg}
          onMouseDown={() => setDragging(true)}
          onMouseDrag={(e) => resizeSidebar(e.x)}
          onMouseDragEnd={() => setDragging(false)}
          onMouseUp={() => setDragging(false)}
        />
        <Main />
      </box>

      <box height={1} flexShrink={0} flexDirection="row" backgroundColor={C.panelAlt} paddingLeft={1}>
        <Show
          when={toast()}
          fallback={
            <text fg={C.dim} wrapMode="none">
              {footer()}
            </text>
          }
        >
          <text fg={toast()!.error ? C.red : C.green} wrapMode="none">
            {toast()!.text}
          </text>
        </Show>
      </box>

      {/* switch a session to another account, model or effort */}
      <Show when={switching() && state.sessions.find((x) => x.id === switching())}>
        <Switcher
          client={client}
          session={state.sessions.find((x) => x.id === switching())!}
          accounts={state.accounts}
          left={Math.max(2, Math.floor((dims().width - SWITCH_W) / 2))}
          top={Math.max(1, Math.floor((dims().height - SWITCH_H) / 2))}
          onClose={() => setSwitching(null)}
          onDone={(next, text) => {
            setSwitching(null)
            upsert(next)
            setSelectedId(next.id)
            flash(text)
          }}
          onError={(text) => flash(text, true)}
        />
      </Show>

      {/* a list to pick from: Ctrl+K, ! */}
      <Show when={picking()}>
        <Picker
          title={picking()!.title}
          items={picking()!.items}
          empty={picking()!.empty}
          width={Math.min(100, dims().width - 4)}
          height={Math.min(22, dims().height - 4)}
          left={Math.max(2, Math.floor((dims().width - Math.min(100, dims().width - 4)) / 2))}
          top={Math.max(1, Math.floor((dims().height - Math.min(22, dims().height - 4)) / 3))}
          onPick={(i) => picking()!.pick(i)}
          onClose={() => setPicking(null)}
        />
      </Show>

      {/* one session's own settings */}
      <Show when={prefsFor() && state.sessions.find((x) => x.id === prefsFor())}>
        <SessionPrefs
          client={client}
          session={state.sessions.find((x) => x.id === prefsFor())!}
          left={Math.max(2, Math.floor((dims().width - PREFS_W) / 2))}
          top={Math.max(1, Math.floor((dims().height - PREFS_H) / 2))}
          onClose={() => setPrefsFor(null)}
          onChange={(next, text) => {
            upsert(next)
            flash(text)
          }}
          onError={(text) => flash(text, true)}
        />
      </Show>

      {/* new session dialog */}
      <Show when={dialog()}>
        <box
          position="absolute"
          left={Math.max(2, Math.floor((dims().width - 72) / 2))}
          top={Math.max(1, Math.floor((dims().height - 19) / 2))}
          width={72}
          height={19}
          border
          borderStyle="rounded"
          borderColor={C.accent}
          title=" New agent session "
          backgroundColor={C.panelAlt}
          flexDirection="column"
          paddingLeft={1}
          paddingRight={1}
        >
          {(() => {
            const label = (i: number, text: string) => (
              <span style={{ fg: form.field === i ? C.accent : C.dim }}>
                {(form.field === i ? "▸ " : "  ") + text.padEnd(10)}
              </span>
            )
            return (
              <>
                <text>
                  {label(field("type"), "type")}
                  <span style={{ fg: form.field === field("type") ? C.accent : C.faint }}>◂ </span>
                  <span
                    style={{ fg: C.bg, bg: C.accent }}
                  >{` ${TASK_TYPES.find((t) => t.id === form.type)?.label ?? form.type} `}</span>
                  <span style={{ fg: form.field === field("type") ? C.accent : C.faint }}> ▸</span>
                  <span style={{ fg: C.faint }}>
                    {`  ${TASK_TYPES.find((t) => t.id === form.type)?.hint ?? ""}`.slice(0, 44)}
                  </span>
                </text>
                <text>
                  {label(field("agent"), "agent")}
                  <For each={AGENTS}>
                    {(a) => (
                      <span
                        style={{
                          fg: form.agent === a ? C.bg : AGENT_COLOR[a],
                          bg: form.agent === a ? AGENT_COLOR[a] : undefined,
                        }}
                      >{`${form.also.includes(a) ? "+" : " "}${a} `}</span>
                    )}
                  </For>
                </text>
                <text fg={C.faint}>
                  {form.also.filter((x) => x !== form.agent).length
                    ? `             also with ${form.also.filter((x) => x !== form.agent).join(", ")}, each in its own worktree (space on an agent adds or removes it)`
                    : "             space: give the same task to this agent too, each in its own worktree"}
                </text>
                <text>
                  {label(field("model"), "model")}
                  <Show when={form.agent !== "shell"} fallback={<span style={{ fg: C.faint }}>n/a</span>}>
                    <span style={{ fg: form.field === field("model") ? C.accent : C.faint }}>◂ </span>
                    <span style={{ fg: form.model === "default" ? C.dim : C.text }}>
                      {form.model === "default" ? `${form.agent}'s default` : form.model}
                    </span>
                    <span style={{ fg: form.field === field("model") ? C.accent : C.faint }}> ▸</span>
                    <span style={{ fg: C.faint }}>{modelCount()}</span>
                    <span style={{ fg: C.dim }}>{modelLabel()}</span>
                  </Show>
                </text>
                <text>
                  {label(field("effort"), "effort")}
                  <Show
                    when={effortChoices().length}
                    fallback={
                      <span style={{ fg: C.faint }}>
                        {form.agent === "opencode"
                          ? "n/a: OpenCode takes it in the model (provider/model#variant)"
                          : modelSetsEffort()
                            ? "n/a: this model sets its own effort"
                            : "n/a"}
                      </span>
                    }
                  >
                    <For each={effortChoices()}>
                      {(e) => (
                        <span
                          style={{
                            fg: form.effort === e ? C.bg : C.text,
                            bg: form.effort === e ? C.accent : undefined,
                          }}
                        >{` ${e} `}</span>
                      )}
                    </For>
                  </Show>
                </text>
                <text>
                  {label(field("repo"), "repo")}
                  <span style={{ fg: form.field === field("repo") ? C.accent : C.faint }}>◂ </span>
                  <span style={{ fg: C.bg, bg: target().repo ? C.purple : C.yellow }}>{` ${target().label} `}</span>
                  <span style={{ fg: form.field === field("repo") ? C.accent : C.faint }}> ▸</span>
                  <span style={{ fg: C.faint }}>
                    {targets().length > 1
                      ? `  ${Math.min(form.target, targets().length - 1) + 1} of ${targets().length}`
                      : ""}
                  </span>
                </text>
                <text>
                  {label(field("account"), "account")}
                  <Show when={form.agent !== "shell"} fallback={<span style={{ fg: C.faint }}>n/a</span>}>
                    <For each={accountChoices()}>
                      {(a) => (
                        <span
                          style={{
                            fg: form.account === a ? C.bg : C.text,
                            bg: form.account === a ? C.accent : undefined,
                          }}
                        >{` ${a} `}</span>
                      )}
                    </For>
                    <span style={{ fg: whoIs(formAccount()?.status).known ? C.dim : C.faint }}>
                      {form.account === "auto"
                        ? "  the least busy"
                        : formAccount()
                          ? `  ${whoIs(formAccount()!.status).text}`
                          : ""}
                    </span>
                  </Show>
                </text>
                <text>
                  {label(field("worktree"), "worktree")}
                  <Show
                    when={target().repo}
                    fallback={<span style={{ fg: C.faint }}>n/a: several repos can't share one worktree</span>}
                  >
                    <span style={{ fg: C.text }}>
                      {form.worktree ? "[x] new branch + worktree" : "[ ] run in the current checkout"}
                    </span>
                  </Show>
                </text>
                {/* Inputs sit on their label's row, in the column every other value uses. */}
                <box flexDirection="row">
                  <text>{label(field("title"), "title")}</text>
                  <input
                    flexGrow={1}
                    focused={form.field === field("title")}
                    value={form.title}
                    placeholder="optional, defaults to the prompt's first line"
                    onInput={(v: string) => setForm("title", v)}
                    backgroundColor={C.panel}
                    textColor={C.text}
                  />
                </box>
                <box flexDirection="row">
                  <text>{label(field("prompt"), "prompt")}</text>
                  <input
                    flexGrow={1}
                    focused={form.field === field("prompt")}
                    value={form.prompt}
                    placeholder="what should the agent do? (empty: just open it)"
                    onInput={(v: string) => setForm("prompt", v)}
                    backgroundColor={C.panel}
                    textColor={C.text}
                  />
                </box>
                <text fg={C.faint}>
                  {"\n  " +
                    (!target().repo
                      ? "runs in the project folder, across its repos"
                      : form.worktree
                        ? `runs in a new worktree next to ${target().label}, on branch arco/<title>`
                        : `runs in ${target().label}'s own checkout`)}
                </text>
              </>
            )
          })()}
        </box>
      </Show>
    </box>
  )
}

type Renderer = Awaited<ReturnType<typeof createCliRenderer>>

/** Shown while the daemon restarts: the screen that was open comes back once the new one answers. */
function Reconnecting(props: { text: string; onQuit: () => void }) {
  const dims = useTerminalDimensions()
  useKeyboard((key: KeyEvent) => {
    if (key.name === "q" || (key.ctrl && key.name === "c")) props.onQuit()
  })
  return (
    <box width={dims().width} height={dims().height} alignItems="center" justifyContent="center" flexDirection="column">
      <text fg={C.dim}>{props.text}…</text>
      <text fg={C.faint}>q quits; agents keep running</text>
    </box>
  )
}

/**
 * The start screen while the daemon is reached and the sessions load; Enter leads to the projects,
 * and a project to its dashboard. Esc goes back a screen. When the daemon restarts, the screen
 * that was open comes back on the new one.
 */
function Root(props: {
  cwd: string
  renderer: Renderer
  quit: (error?: unknown) => void
  /** Takes a new connection; false once quitting, when it is closed instead. */
  onClient: (c: ArcoClient) => boolean
  /** The daemon went for good: quit, saying so. */
  lost: (message: string) => void
}) {
  const [steps, setSteps] = createStore<Step[]>([])
  const [client, setClient] = createSignal<ArcoClient | null>(null)
  const [screen, setScreen] = createSignal<"start" | "projects" | "dashboard">("start")
  const [tab, setTab] = createSignal<HomeTab>("projects")
  const [project, setProject] = createSignal<ProjectView | null>(null)
  /** The session the dashboard opens on (a sign-in started from the Accounts tab). */
  const [focus, setFocus] = createSignal<string | null>(null)
  /** What the dashboard had selected, to select again after a restart. */
  const [selected, setSelected] = createSignal<string | null>(null)
  const [reconnecting, setReconnecting] = createSignal<string | null>(null)
  let failure: unknown = null

  const keep = (c: ArcoClient) => {
    if (!props.onClient(c)) return false
    onDaemonGone(c, (why) => void comeBack(why))
    return true
  }
  /** The daemon went away: after a restart, wait for the new one and carry on there. */
  const comeBack = async (why: DaemonGone) => {
    if (why === "stopped")
      return props.lost("The arco daemon was stopped. Its agents continue when it starts again: arco")
    batch(() => {
      setReconnecting(why === "restart" ? "the arco daemon is restarting" : "lost the arco daemon; waiting for it")
      setClient(null)
    })
    const c = await reconnectDaemon("tui", why === "restart" ? 30_000 : 10_000)
    if (!c) {
      return props.lost(
        why === "restart"
          ? "The arco daemon didn't come back after restarting."
          : "Lost connection to the arco daemon. `arco` starts it again, and its agents continue.",
      )
    }
    if (!keep(c)) return
    batch(() => {
      setClient(c)
      setReconnecting(null)
    })
  }

  onMount(async () => {
    const running = await isDaemonRunning()
    setSteps([{ label: running ? "connecting to the daemon" : "starting the daemon", state: "running" }])
    let c: ArcoClient
    try {
      c = await ArcoClient.connect({ client: "tui" })
    } catch (e) {
      failure = e
      setSteps(0, {
        state: "failed",
        label: running ? "couldn't reach the daemon" : "couldn't start the daemon",
        detail: (e as Error).message,
      })
      return
    }
    if (!keep(c)) return
    setSteps(0, { state: "done", label: running ? "daemon running" : "daemon started" })
    setSteps(1, { label: "loading sessions", state: "running" })
    try {
      const list: SessionInfo[] = await c.request("session.list")
      setSteps(1, { state: "done", label: sessionsLine({ total: list.length, ...sessionCounts(list) }) })
    } catch (e) {
      failure = e
      setSteps(1, { state: "failed", label: "couldn't load the sessions", detail: (e as Error).message })
      return
    }
    setClient(c)
  })

  return (
    <Switch
      fallback={
        <Show
          when={reconnecting()}
          fallback={
            <Splash
              version={VERSION}
              steps={steps}
              ready={client() !== null}
              onStart={() => setScreen("projects")}
              onQuit={() => props.quit(failure)}
            />
          }
        >
          <Reconnecting text={reconnecting()!} onQuit={() => props.quit()} />
        </Show>
      }
    >
      <Match when={screen() === "dashboard" && client() && project()}>
        <App
          client={client()!}
          project={project()!}
          focus={focus()}
          select={selected()}
          onSelect={setSelected}
          back={() => {
            setFocus(null)
            setScreen("projects")
          }}
          quit={() => props.quit()}
          renderer={props.renderer}
        />
      </Match>
      <Match when={screen() === "projects" && client() && tab() === "projects"}>
        <Projects
          client={client()!}
          cwd={props.cwd}
          lastId={project()?.id ?? null}
          onOpen={(p) => {
            setProject(p)
            setScreen("dashboard")
          }}
          onTab={setTab}
          onBack={() => setScreen("start")}
          onQuit={() => props.quit()}
        />
      </Match>
      <Match when={screen() === "projects" && client() && tab() === "accounts"}>
        <Accounts
          client={client()!}
          tab={tab()}
          onTab={setTab}
          onSignIn={(s) => {
            // Sign-ins run in arco's own folder: a dashboard of that folder shows them.
            setProject({
              id: "",
              name: "sign in",
              path: paths.home,
              createdAt: 0,
              openedAt: null,
              exists: true,
              repos: [],
            })
            setFocus(s.id)
            setScreen("dashboard")
          }}
          onBack={() => setScreen("start")}
          onQuit={() => props.quit()}
        />
      </Match>
      <Match when={screen() === "projects" && client() && tab() === "skills"}>
        <Skills
          client={client()!}
          cwd={props.cwd}
          tab={tab()}
          onTab={setTab}
          onBack={() => setScreen("start")}
          onQuit={() => props.quit()}
        />
      </Match>
      <Match when={screen() === "projects" && client() && tab() === "activity"}>
        <Activity
          client={client()!}
          tab={tab()}
          onTab={setTab}
          onBack={() => setScreen("start")}
          onQuit={() => props.quit()}
        />
      </Match>
      <Match when={screen() === "projects" && client() && tab() === "settings"}>
        <Settings
          client={client()!}
          tab={tab()}
          onTab={setTab}
          onBack={() => setScreen("start")}
          onQuit={() => props.quit()}
        />
      </Match>
    </Switch>
  )
}

export async function startApp(opts: { cwd: string }): Promise<void> {
  loadIconStyle()
  const renderer = await createCliRenderer({ exitOnCtrlC: false, targetFps: 30 })
  let client: ArcoClient | null = null
  let finished = false
  let resolveQuit!: (error: unknown) => void
  const quitP = new Promise<unknown>((r) => (resolveQuit = r))
  const quit = (error: unknown = null) => {
    if (finished) return
    finished = true
    renderer.destroy()
    client?.close()
    resolveQuit(error)
  }
  let lostMessage: string | null = null
  const onClient = (c: ArcoClient) => {
    // Quit while the daemon was still starting (or restarting): this client is no longer wanted.
    if (finished) {
      c.close()
      return false
    }
    client = c
    return true
  }
  const lost = (message: string) => {
    if (finished) return
    finished = true
    lostMessage = message
    renderer.destroy()
    resolveQuit(null)
  }
  await render(() => <Root cwd={opts.cwd} renderer={renderer} quit={quit} onClient={onClient} lost={lost} />, renderer)
  const error = await quitP
  // The renderer restores the terminal asynchronously; anything written before that lands on the
  // alternate screen and vanishes with it.
  await renderer.closed.catch(() => {})
  // A daemon that couldn't be reached is reported like any other failed command.
  if (error) throw error
  if (lostMessage) process.stderr.write(lostMessage + "\n")
  else if (client)
    process.stdout.write(
      "arco: agents keep running in the background. `arco` reopens the dashboard, `arco ls` lists them.\n",
    )
}
