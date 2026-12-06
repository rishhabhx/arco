/**
 * the projects screen: the folders the user works in, saved under names, most recently opened
 * first. choosing one opens its dashboard. a new one is a folder chosen here (the repo arco was
 * started in is offered directly), named (the folder's name by default), then opened. a project is
 * one repo or a parent folder holding several, each with its own history.
 */
import path from "node:path"
import type { KeyEvent } from "@opentui/core"
import { useKeyboard, useTerminalDimensions } from "@opentui/solid"
import { createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js"
import {
  findRepos,
  isInside,
  listFolders,
  repoRootOf,
  sessionHome,
  uniqueName,
  type ArcoClient,
  type FolderList,
  type ProjectRepo,
  type ProjectView,
  type SessionInfo,
} from "@arco/core"
import { C, sessionCounts, shortPath } from "../ui/theme.ts"
import { HomeHeader, TAB_KEYS, tabKey, type HomeTab } from "./tabs.tsx"
import { Card, CARD_CHROME } from "../ui/card.tsx"
import { lead } from "../ui/icons.ts"
import { fitHints } from "../ui/meters.ts"
import { rowClick, wheel } from "../ui/mouse.ts"

export { shortPath }

type Item = { kind: "project"; p: ProjectView } | { kind: "here"; path: string } | { kind: "browse" }
type FolderRow = { kind: "use" | "up" | "dir"; name: string; path: string; repo?: boolean }
interface Seg {
  text: string
  fg: string
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`

/** "4 repos · 2 working · 1 needs you", in colour. */
function summary(repos: number | null, sessions: SessionInfo[]): Seg[] {
  const segs: Seg[] = [
    { text: repos === null ? "folder missing" : plural(repos, "repo"), fg: repos === null ? C.red : C.dim },
  ]
  const c = sessionCounts(sessions)
  if (c.working) segs.push({ text: `${c.working} working`, fg: C.cyan })
  if (c.attention) segs.push({ text: `${c.attention} need${c.attention === 1 ? "s" : ""} you`, fg: C.red })
  if (c.waiting) segs.push({ text: `${c.waiting} waiting`, fg: C.yellow })
  return segs.flatMap((s, i) => (i ? [{ text: " · ", fg: C.faint }, s] : [s]))
}

export function Projects(props: {
  client: ArcoClient
  cwd: string
  /** the project to have selected, e.g. the one just left. */
  lastId: string | null
  onOpen: (p: ProjectView) => void
  onTab: (t: HomeTab) => void
  onBack: () => void
  onQuit: () => void
}) {
  const dims = useTerminalDimensions()
  const width = () => Math.max(40, Math.min(120, dims().width - 4))
  const [projects, setProjects] = createSignal<ProjectView[]>([])
  const [sessions, setSessions] = createSignal<SessionInfo[]>([])
  const [loaded, setLoaded] = createSignal(false)
  const [sel, setSel] = createSignal(0)
  const [mode, setMode] = createSignal<"list" | "rename" | "browse" | "name">("list")
  const [text, setText] = createSignal("")
  const [confirm, setConfirm] = createSignal<string | null>(null)
  const [toast, setToast] = createSignal<{ text: string; error?: boolean } | null>(null)
  const [folder, setFolder] = createSignal<FolderList | null>(null)
  const [filter, setFilter] = createSignal("")
  const [fsel, setFsel] = createSignal(0)
  const [chosen, setChosen] = createSignal<{ path: string; repos: ProjectRepo[]; from: "list" | "browse" } | null>(null)

  // a daemon started by an older arco keeps running until it is stopped, and knows no projects.
  const [outdated, setOutdated] = createSignal(false)
  const OUTDATED =
    "The running daemon is from an older arco: q, then arco daemon restart (its agents wait to be resumed), then arco"

  const flash = (t: string, error = false) => {
    setToast({ text: t, error })
    setTimeout(() => setToast((x) => (x?.text === t ? null : x)), 4500)
  }
  const run = async (fn: () => Promise<unknown>) => {
    try {
      await fn()
    } catch (e: any) {
      if (e?.reason === "unknown_method") return flash(OUTDATED, true)
      flash(`${e?.message ?? e}${e?.next ? `  (${e.next})` : ""}`, true)
    }
  }

  // the repo arco was started in (or a folder of repos), offered when no saved project holds it.
  const candidate = repoRootOf(props.cwd) ?? (findRepos(props.cwd, 1).length ? path.resolve(props.cwd) : null)
  const sorted = createMemo(() =>
    [...projects()].sort((a, b) => (b.openedAt ?? 0) - (a.openedAt ?? 0) || b.createdAt - a.createdAt),
  )
  const here = createMemo(() => (candidate && !projects().some((p) => isInside(p.path, candidate)) ? candidate : null))
  const items = createMemo<Item[]>(() => [
    ...sorted().map((p) => ({ kind: "project" as const, p })),
    ...(here() ? [{ kind: "here" as const, path: here()! }] : []),
    { kind: "browse" as const },
  ])
  const current = () => items()[Math.min(sel(), items().length - 1)]
  const sessionsOf = (p: ProjectView) => sessions().filter((s) => isInside(p.path, sessionHome(s)))

  const load = async () => {
    const [ps, ss] = await Promise.all([
      props.client.request("project.list").catch((e: any) => {
        if (e?.reason !== "unknown_method") throw e
        setOutdated(true)
        return []
      }),
      props.client.request("session.list"),
    ])
    setProjects(ps)
    setSessions(ss)
  }
  onMount(async () => {
    await run(load)
    const list = items()
    let i = props.lastId ? list.findIndex((it) => it.kind === "project" && it.p.id === props.lastId) : -1
    if (i < 0) {
      // the deepest saved project that holds the folder arco was started in.
      let best = -1
      list.forEach((it, k) => {
        if (
          it.kind === "project" &&
          isInside(it.p.path, props.cwd) &&
          (best < 0 || it.p.path.length > (list[best] as { p: ProjectView }).p.path.length)
        )
          best = k
      })
      i = best
    }
    if (i < 0) i = list.findIndex((it) => it.kind === "here")
    setSel(Math.max(0, i))
    setLoaded(true)
  })
  const timer = setInterval(() => void props.client.request("session.list").then(setSessions, () => {}), 2000)
  onCleanup(() => clearInterval(timer))

  // ---- actions

  // opened on the next turn, so the key that opened it never reaches the dashboard.
  const open = (p: ProjectView) =>
    run(async () => {
      if (!p.exists) throw new Error(`${p.path} is gone; x removes ${p.name} from the list`)
      const opened: ProjectView = await props.client.request("project.open", { id: p.id })
      setTimeout(() => props.onOpen(opened), 0)
    })
  const startNaming = (dir: string) => {
    setChosen({ path: dir, repos: findRepos(dir), from: mode() === "browse" ? "browse" : "list" })
    setText(
      uniqueName(
        path.basename(dir) || dir,
        projects().map((p) => p.name),
      ),
    )
    setMode("name")
  }
  const save = () =>
    run(async () => {
      const c = chosen()
      if (!c) return
      const r: { project: ProjectView } = await props.client.request("project.add", {
        path: c.path,
        name: text().trim() || undefined,
      })
      const opened: ProjectView = await props.client.request("project.open", { id: r.project.id })
      setTimeout(() => props.onOpen(opened), 0)
    })
  const rename = (p: ProjectView) =>
    run(async () => {
      await props.client.request("project.rename", { id: p.id, name: text() })
      await load()
      setMode("list")
      flash(`Renamed to ${text().trim()}`)
    })
  const remove = (p: ProjectView) =>
    run(async () => {
      await props.client.request("project.remove", { id: p.id })
      await load()
      setSel((i) => Math.min(i, items().length - 1))
      flash(`Removed ${p.name} from projects; its folder and agents are untouched`)
    })

  // ---- folder browser

  const browse = (dir: string) => {
    setFolder(listFolders(dir))
    setFilter("")
    setMode("browse")
    setFsel(firstDir())
  }
  const folderRows = createMemo<FolderRow[]>(() => {
    const f = folder()
    if (!f) return []
    const q = filter().toLowerCase()
    const rows: FolderRow[] = []
    if (f.path) rows.push({ kind: "use", name: "use this folder", path: f.path })
    if (f.parent !== null && !q) rows.push({ kind: "up", name: "..", path: f.parent })
    for (const d of f.folders) if (!q || d.name.toLowerCase().includes(q)) rows.push({ kind: "dir", ...d })
    return rows
  })
  const firstDir = () =>
    Math.max(
      0,
      folderRows().findIndex((r) => r.kind === "dir"),
    )
  const visibleRows = createMemo(() => {
    const room = Math.max(3, dims().height - 10)
    const rows = folderRows()
    const start = Math.max(0, Math.min(fsel() - Math.floor(room / 2), rows.length - room))
    return rows.slice(start, start + room).map((r, k) => ({ r, i: start + k }))
  })

  // ---- keys

  useKeyboard((key: KeyEvent) => {
    const m = mode()
    if (m === "rename" || m === "name") {
      if (key.name === "return") {
        const it = current()
        if (m === "name") void save()
        else if (it?.kind === "project") void rename(it.p)
      } else if (key.name === "escape") setMode(m === "name" ? (chosen()?.from ?? "list") : "list")
      else return // typing goes to the input
      key.stopPropagation()
      key.preventDefault()
      return
    }
    // the list and the browser own the keyboard: no key may also reach an input that opens now.
    key.stopPropagation()
    key.preventDefault()
    if (key.ctrl && key.name === "c") return props.onQuit()

    if (m === "browse") {
      const rows = folderRows()
      const row = rows[fsel()]
      const f = folder()!
      if (key.name === "up") setFsel((i) => Math.max(0, i - 1))
      else if (key.name === "down") setFsel((i) => Math.min(rows.length - 1, i + 1))
      else if (key.name === "pageup") setFsel((i) => Math.max(0, i - 10))
      else if (key.name === "pagedown") setFsel((i) => Math.min(rows.length - 1, i + 10))
      else if (key.name === "return" && row) enterFolder(row)
      else if (key.name === "right" && row?.kind === "dir") browse(row.path)
      else if (key.name === "tab" && row && row.kind !== "up") startNaming(row.path)
      else if ((key.name === "left" || (key.name === "backspace" && !filter())) && f.parent !== null) browse(f.parent)
      else if (key.name === "backspace") {
        setFilter((q) => q.slice(0, -1))
        setFsel(firstDir())
      } else if (key.name === "escape") {
        if (filter()) {
          setFilter("")
          setFsel(firstDir())
        } else setMode("list")
      } else if (key.sequence && key.sequence.length === 1 && key.sequence >= " " && !key.ctrl && !key.meta) {
        setFilter((q) => q + key.sequence)
        setFsel(firstDir())
      }
      return
    }

    if (tabKey(key, "projects", props.onTab)) return
    const it = current()
    if (key.name !== "x") setConfirm(null)
    switch (key.name) {
      case "up":
      case "k":
        return setSel((i) => Math.max(0, i - 1))
      case "down":
      case "j":
        return setSel((i) => Math.min(items().length - 1, i + 1))
      case "return":
        return activate(it)
      case "n":
      case "o":
        return browse(props.cwd)
      case "r":
        if (it?.kind !== "project") return
        setText(it.p.name)
        return setMode("rename")
      case "x":
        if (it?.kind !== "project") return
        if (confirm() !== it.p.id) {
          setConfirm(it.p.id)
          return flash(`Press x again to remove ${it.p.name} from projects (its folder and agents stay)`)
        }
        setConfirm(null)
        return void remove(it.p)
      case "escape":
        return props.onBack()
      case "q":
        return props.onQuit()
    }
  })

  // ---- render

  // wide enough for "+ open a folder…" and the names, up to a limit.
  const nameW = () =>
    Math.min(28, Math.max(16, ...sorted().map((p) => p.name.length), here() ? path.basename(here()!).length + 2 : 0))
  const SUMMARY_W = 38
  const pathW = () => width() - CARD_CHROME - nameW() - SUMMARY_W - 8

  /** Enter (or a click on the row selected): open the project, name this folder, or browse for one. */
  const activate = (it: Item | undefined) => {
    if (!it) return
    if (it.kind === "project") return void open(it.p)
    if (it.kind === "here") return startNaming(it.path)
    return browse(props.cwd)
  }
  /** a folder row chosen: the folder itself to save, else into it. */
  const enterFolder = (row: { kind: string; path: string }) => {
    if (row.kind === "use") startNaming(row.path)
    else browse(row.path)
  }

  const Row = (p: { item: Item; selected: boolean; index: number }) => {
    const it = p.item
    const name =
      it.kind === "project" ? it.p.name : it.kind === "here" ? path.basename(it.path) || it.path : "open a folder…"
    const segs = (): Seg[] =>
      it.kind === "project"
        ? summary(it.p.exists ? it.p.repos.length : null, sessionsOf(it.p))
        : it.kind === "here"
          ? [{ text: "this folder · not saved yet", fg: C.dim }]
          : [{ text: "choose any folder to save as a project", fg: C.dim }]
    const used = () => segs().reduce((n, s) => n + s.text.length, 0)
    const where = it.kind === "browse" ? "" : shortPath(it.kind === "project" ? it.p.path : it.path, pathW())
    return (
      <box
        backgroundColor={p.selected ? C.selection : undefined}
        paddingLeft={1}
        {...rowClick(
          () => p.selected,
          () => setSel(p.index),
          () => activate(it),
        )}
      >
        <text>
          <span style={{ fg: p.selected ? C.accent : C.faint }}>{p.selected ? "› " : "  "}</span>
          <span style={{ fg: it.kind === "project" ? C.text : C.accent }}>
            {((it.kind === "project" ? lead("repo") : lead("add")) + name).slice(0, nameW()).padEnd(nameW())}
          </span>
          <span>{"  "}</span>
          <For each={segs()}>{(s) => <span style={{ fg: s.fg }}>{s.text}</span>}</For>
          <span>{" ".repeat(Math.max(1, SUMMARY_W - used()))}</span>
          <span style={{ fg: C.faint }}>{where}</span>
        </text>
      </box>
    )
  }

  const hints = () =>
    mode() === "browse"
      ? "↑↓ choose  ⏎ open  ← up  tab pick this folder  type to filter  esc cancel"
      : mode() === "name"
        ? "⏎ save and open  esc back"
        : mode() === "rename"
          ? "⏎ save  esc cancel"
          : `↑↓ choose  ⏎ open  n new from a folder  r rename  x remove  ${TAB_KEYS}  esc back  q quit`

  return (
    <box flexDirection="column" width="100%" height="100%" backgroundColor={C.bg}>
      <HomeHeader
        onTab={props.onTab}
        tab="projects"
        right={loaded() && !outdated() ? `${plural(projects().length, "project")} saved` : ""}
      />

      <box flexGrow={1} flexDirection="column" alignItems="center" paddingTop={1}>
        <box flexDirection="column" width={width()}>
          <Show when={mode() === "list" || mode() === "rename"}>
            <Card title="Projects" icon="projects" width={width()}>
              <Show when={outdated()}>
                <text fg={C.red}>
                  {" "}
                  The running arco daemon is from an older arco, which can't save or list projects.
                </text>
                <text fg={C.dim}>
                  {" "}
                  To switch: q, then arco daemon restart (the agents it runs wait to be resumed), then arco.
                </text>
                <text> </text>
              </Show>
              <Show when={loaded() && !outdated() && !projects().length}>
                <text fg={C.dim}> No projects yet. Save the folder you work in, or choose one.</text>
              </Show>
              <box
                flexDirection="column"
                onMouseScroll={wheel((d) => setSel((i) => Math.max(0, Math.min(items().length - 1, i + d))))}
              >
                <For each={items()}>{(it, i) => <Row item={it} selected={i() === sel()} index={i()} />}</For>
              </box>
            </Card>
            <Show when={mode() === "rename"}>
              <Card
                title={`Rename ${current()?.kind === "project" ? (current() as { p: ProjectView }).p.name : ""}`}
                hint="⏎ save  esc cancel"
                width={width()}
                accent
              >
                <input
                  focused
                  value={text()}
                  onInput={(v: string) => setText(v)}
                  backgroundColor={C.panel}
                  textColor={C.text}
                />
              </Card>
            </Show>
          </Show>

          <Show when={mode() === "browse" && folder()}>
            <Card title={`Open a folder · ${shortPath(folder()!.path || "drives", width() - 24)}`} width={width()}>
              <Show when={filter()}>
                <text>
                  <span style={{ fg: C.dim }}> filter </span>
                  <span style={{ fg: C.accent }}>{filter()}</span>
                </text>
              </Show>
              <Show when={!folderRows().some((r) => r.kind === "dir")}>
                <text fg={C.dim}>{filter() ? " No folder matches." : " No folders inside."}</text>
              </Show>
              <box
                flexDirection="column"
                onMouseScroll={wheel((d) => setFsel((i) => Math.max(0, Math.min(folderRows().length - 1, i + d))))}
              >
                <For each={visibleRows()}>
                  {({ r, i }) => (
                    <box
                      backgroundColor={i === fsel() ? C.selection : undefined}
                      paddingLeft={1}
                      {...rowClick(
                        () => i === fsel(),
                        () => setFsel(i),
                        () => enterFolder(r),
                      )}
                    >
                      <text>
                        <span style={{ fg: i === fsel() ? C.accent : C.faint }}>{i === fsel() ? "› " : "  "}</span>
                        <span style={{ fg: r.kind === "use" ? C.green : r.kind === "up" ? C.dim : C.text }}>
                          {(r.kind === "use" ? "✓ " : "") + r.name}
                        </span>
                        <Show when={r.repo}>
                          <span style={{ fg: C.purple }}>{"  git"}</span>
                        </Show>
                      </text>
                    </box>
                  )}
                </For>
              </box>
            </Card>
          </Show>

          <Show when={mode() === "name" && chosen()}>
            <Card title="New project" icon="add" width={width()} accent>
              <text wrapMode="none">
                <span style={{ fg: C.dim }}>{"folder  "}</span>
                <span style={{ fg: C.text }}>{shortPath(chosen()!.path, width() - CARD_CHROME - 8)}</span>
              </text>
              <text wrapMode="none">
                <span style={{ fg: C.dim }}>{"repos   "}</span>
                <span style={{ fg: C.text }}>
                  {chosen()!.repos.length
                    ? `${plural(chosen()!.repos.length, "repo")}: ${chosen()!
                        .repos.map((r) => (r.rel === "." ? "this folder" : r.rel.replaceAll("\\", "/")))
                        .join(", ")}`.slice(0, width() - CARD_CHROME - 8)
                    : "no git repositories yet (agents can still work in it)"}
                </span>
              </text>
              <text> </text>
              <box flexDirection="row">
                <text fg={C.dim}>{"name    "}</text>
                <input
                  flexGrow={1}
                  focused
                  value={text()}
                  onInput={(v: string) => setText(v)}
                  backgroundColor={C.panel}
                  textColor={C.text}
                />
              </box>
            </Card>
          </Show>
        </box>
      </box>

      <box height={1} flexDirection="row" backgroundColor={C.panelAlt} paddingLeft={1}>
        <Show
          when={toast()}
          fallback={
            <text fg={C.dim} wrapMode="none">
              {fitHints(hints(), dims().width - 2, mode() === "list" ? 2 : 1)}
            </text>
          }
        >
          <text fg={toast()!.error ? C.red : C.green}>{toast()!.text}</text>
        </Show>
      </box>
    </box>
  )
}
