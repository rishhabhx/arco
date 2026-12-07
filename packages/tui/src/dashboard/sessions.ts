/**
 * the dashboard's sessions: the list as the daemon reports it, grouped by repository, what's
 * selected, conflicts between sessions, and the accounts agents can run on. the terminal's title
 * says how many agents need you, and the bell rings when one starts to.
 */
import path from "node:path"
import { batch, createEffect, createMemo, createSignal, onCleanup } from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import {
  isInside,
  loadUserConfig,
  noticeKind,
  roleOf,
  sessionHome,
  sessionPref,
  type AccountProbe,
  type ConflictReport,
  type SessionInfo,
} from "@arco/core"
import { isSnoozed } from "../ui/theme.ts"
import type { AccountRow } from "../ui/accounts.ts"
import { limitKnown } from "./shared.ts"
import type { Screen } from "./screen.ts"

export function createSessions(screen: Screen) {
  const { props, client, renderer, mode } = screen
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
  // the project's sessions, or (f) every session arco knows of.
  const [scope, setScope] = createSignal<"project" | "all">("project")
  const repoKey = (p: string | null) => (p ? p.replace(/[\\/]+$/, "").toLowerCase() : "")
  const inProject = (p: string | null) => isInside(props.project.path, p)
  /** a repo by its place in the project ("backend", or the project's name for its own folder). */
  const repoLabel = (p: string | null) =>
    !p
      ? "no repository"
      : inProject(p)
        ? path.relative(props.project.path, p).replaceAll("\\", "/") || props.project.name
        : p.split(/[\\/]/).filter(Boolean).pop()!
  const visibleSessions = createMemo(() =>
    scope() === "project" ? state.sessions.filter((s) => inProject(sessionHome(s))) : state.sessions,
  )
  /** the project's arco agent: always first. */
  const isAgent = (s: SessionInfo) => s.meta.orchestrator === true
  /** sessions grouped by repository (the project's first), reviews nested under their author. */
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
      ([, a], [, b]) =>
        Number(b.sessions.some(isAgent)) - Number(a.sessions.some(isAgent)) ||
        Number(inProject(b.path)) - Number(inProject(a.path)) ||
        b.last - a.last,
    )
    return groups.map(([, g]) => {
      // snoozed ones last.
      const top = g.sessions
        .filter((s) => !s.parentId || !g.sessions.some((p) => p.id === s.parentId))
        .sort((x, y) => Number(isAgent(y)) - Number(isAgent(x)) || Number(isSnoozed(x)) - Number(isSnoozed(y)))
      const rows: { s: SessionInfo; depth: number }[] = []
      const seen = new Set<string>()
      // hand-offs and reviews nest under the session they came from, at any depth (indent capped).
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
  // sessions that arrive after the dashboard opens (agents found in their records): the first is selected.
  createEffect(() => {
    if (!selected() && ordered()[0]) setSelectedId(ordered()[0]!.s.id)
  })
  const resumeKey = () => {
    const s = selected()
    return limitKnown(s) ? (s!.meta.resumeAtReset ? "R cancel resume" : "R resume at reset") : "R resume"
  }
  const move = (delta: number) => {
    const list = ordered()
    if (!list.length) return
    const i = Math.max(
      0,
      list.findIndex((x) => x.s.id === selectedId()),
    )
    setSelectedId(list[Math.min(list.length - 1, Math.max(0, i + delta))]!.s.id)
  }
  const upsert = (s: SessionInfo) => {
    const i = state.sessions.findIndex((x) => x.id === s.id)
    if (i >= 0) setState("sessions", i, reconcile(s))
    else setState("sessions", (list) => [s, ...list])
  }
  /** the sessions and conflicts as they are now; the events below keep them current. */
  const load = async () => {
    const snap = await client.request("subscribe")
    batch(() => {
      setState("sessions", snap.sessions)
      setState("conflicts", snap.conflicts)
    })
  }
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
  // the terminal's title says how many agents need you; the bell rings when one starts to.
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
    // typing into it: the user sees it already.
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
  // not the empty selection it opens with: that would forget the one to select again.
  createEffect(() => {
    const id = selectedId()
    if (id) props.onSelect?.(id)
  })
  // what each account's agent says about it (email, plan, limits): the daemon asks again when it's five minutes old.
  const [probes, setProbes] = createSignal<Record<string, AccountProbe>>({})
  const refreshProbes = async () => {
    const p = await client.request("account.probes", {}).catch(() => null)
    if (p) setProbes(p)
  }
  const conflictTimer = setInterval(() => void client.request("conflicts.scan", {}).catch(() => {}), 45_000)
  const probeTimer = setInterval(() => void refreshProbes(), 60_000)
  onCleanup(() => {
    for (const off of offs) off()
    clearInterval(conflictTimer)
    clearInterval(probeTimer)
  })
  // with who each is signed in as (the daemon asks the agents at most every two minutes).
  const refreshAccounts = async () => {
    void refreshProbes()
    setState("accounts", reconcile(await client.request("account.list", { status: true })))
  }
  const conflictCount = createMemo(() =>
    state.conflicts.reduce((n, r) => n + r.conflicts.length + r.baseConflicts.length, 0),
  )
  const overlapsFor = (id: string) => state.conflicts.flatMap((r) => r.overlaps.filter((o) => o.sessions.includes(id)))
  const conflictsFor = (id: string) =>
    state.conflicts.flatMap((r) => r.conflicts.filter((c) => c.a === id || c.b === id))

  return {
    state,
    selectedId,
    setSelectedId,
    scope,
    setScope,
    inProject,
    repoLabel,
    visibleSessions,
    grouped,
    ordered,
    selected,
    resumeKey,
    move,
    upsert,
    load,
    refreshAccounts,
    probes,
    conflictCount,
    overlapsFor,
    conflictsFor,
  }
}

export type Sessions = ReturnType<typeof createSessions>
