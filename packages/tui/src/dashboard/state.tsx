/** The dashboard's state: its sessions and what's selected, the embedded terminal, the diff, the new-session form, and the actions on them. */
import path from "node:path"
import { mkdirSync, writeFileSync } from "node:fs"
import {
  type createCliRenderer,
  EmbeddedTerminalRenderable,
  RGBA,
  SyntaxStyle,
  type BoxRenderable,
  type TerminalColors,
} from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { batch, createEffect, createMemo, createSignal, on, onCleanup, onMount } from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import {
  type ArcoClient,
  isInside,
  loadUserConfig,
  noticeKind,
  roleOf,
  sessionPref,
  openInTerminal,
  samePath,
  sessionHome,
  type AgentKind,
  type Attachment,
  type ConflictReport,
  type ProjectView,
  type SessionInfo,
  paths,
  ReplyFilter,
  EFFORT_AGENTS,
  listModels,
  loadSettings,
  resolveTask,
  type AgentModels,
  type TaskType,
} from "@arco/core"
import { C, isSnoozed, splitPatch } from "../ui/theme.ts"
import { paletteSequences } from "../ui/palette.ts"
import type { AccountRow } from "../ui/accounts.ts"
import type { PickItem } from "../ui/picker.tsx"
import {
  SIDEBAR_DEFAULT,
  SIDEBAR_MIN,
  PANE_MIN,
  FORM_INNER_W,
  uiStateFile,
  loadUiState,
  type View,
  type DiffState,
} from "./shared.ts"

/** What the dashboard is given: the daemon client, the project, the renderer, and where back and quit go. */
export type AppProps = {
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
}

/** The dashboard's state and what acts on it, for its keys and its view to share. */
export function createDashboard(props: AppProps) {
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

  return {
    props,
    client,
    renderer,
    reselect,
    dims,
    state,
    setState,
    selectedId,
    setSelectedId,
    view,
    setView,
    mode,
    setMode,
    tick,
    setTick,
    toast,
    setToast,
    confirm,
    setConfirm,
    dialog,
    setDialog,
    switching,
    setSwitching,
    prefsFor,
    setPrefsFor,
    picking,
    setPicking,
    diff,
    setDiff,
    diffIndex,
    setDiffIndex,
    diffTurn,
    setDiffTurn,
    turns,
    setTurns,
    events,
    setEvents,
    scope,
    setScope,
    repoKey,
    inProject,
    repoLabel,
    visibleSessions,
    grouped,
    ordered,
    selected,
    live,
    limitKnown,
    resumeKey,
    clockAt,
    sidebarWant,
    setSidebarWant,
    dragging,
    setDragging,
    fitSidebar,
    side,
    get saveTimer() {
      return saveTimer
    },
    set saveTimer(v) {
      saveTimer = v
    },
    resizeSidebar,
    mainW,
    pane,
    flash,
    run,
    upsert,
    offs,
    get cfgAt() {
      return cfgAt
    },
    set cfgAt(v) {
      cfgAt = v
    },
    get cfg() {
      return cfg
    },
    set cfg(v) {
      cfg = v
    },
    config,
    ring,
    timer,
    conflictTimer,
    refreshAccounts,
    get host() {
      return host
    },
    set host(v) {
      host = v
    },
    get term() {
      return term
    },
    set term(v) {
      term = v
    },
    get att() {
      return att
    },
    set att(v) {
      att = v
    },
    get attachSeq() {
      return attachSeq
    },
    set attachSeq(v) {
      attachSeq = v
    },
    get outerColors() {
      return outerColors
    },
    set outerColors(v) {
      outerColors = v
    },
    applyOuterColors,
    teardown,
    attachTo,
    enterTerminal,
    leaveTerminal,
    loadDiff,
    loadEvents,
    syntax,
    move,
    openExternal,
    conflictCount,
    overlapsFor,
    conflictsFor,
    form,
    setForm,
    FIELDS,
    field,
    models,
    setModels,
    loadModels,
    modelChoices,
    modelSetsEffort,
    effortChoices,
    modelCount,
    modelLabel,
    applyType,
    accountsFor,
    defaultLabel,
    accountChoices,
    formAccount,
    cycle,
    targets,
    target,
    openDialog,
    submitDialog,
  }
}

export type Dashboard = ReturnType<typeof createDashboard>
