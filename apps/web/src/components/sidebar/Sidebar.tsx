/**
 * the sidebar: every paired host's projects and their threads, newest activity first. a project folds; long lists
 * show the first few until asked; done threads can be hidden.
 */
import type { ConnectionState } from "@arco/client"
import {
  ChevronRight,
  Eye,
  EyeOff,
  FolderGit2,
  MonitorSmartphone,
  PanelLeftClose,
  Pin,
  PinOff,
  Plus,
  Search,
  CircleDot,
  GitPullRequest,
  Workflow,
  History,
  Settings,
  SquarePen,
} from "lucide-react"
import { useEffect, useState } from "react"
import { useLocal } from "../../lib/local.ts"
import { navigate, newPath, type Route } from "../../router.ts"
import { type ProjectGroup, useObservable, useWorkspace } from "../../state.ts"
import { Button } from "../../ui/button.tsx"
import { cn } from "../../ui/cn.ts"
import { Kbd, MOD } from "../../ui/misc.tsx"
import { Tip } from "../../ui/tooltip.tsx"
import { openPalette } from "../palette/CommandPalette.tsx"
import { SelectionBar } from "./SelectionBar.tsx"
import { ThreadRow } from "./ThreadRow.tsx"
import { type Picked, selection } from "../../lib/selection.ts"

const FIRST = 6

export function ConnDot({ state, className }: { state: ConnectionState; className?: string }) {
  const tone =
    state.phase === "live"
      ? "bg-success"
      : state.phase === "connecting"
        ? "bg-warning animate-pulse"
        : state.phase === "unauthorized"
          ? "bg-destructive"
          : "bg-muted-foreground/50"
  return (
    <Tip
      content={
        state.phase === "live"
          ? state.route === "relay"
            ? "Connected through its relay"
            : "Connected"
          : (state.error ?? state.phase)
      }
    >
      <span className={cn("inline-block size-2 shrink-0 rounded-full", tone, className)} />
    </Tip>
  )
}

function HostHeader({ group }: { group: ProjectGroup }) {
  const st = useObservable(group.host.conn.state)
  return (
    <div className="flex items-center gap-2 px-2 pb-1 pt-3 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
      <MonitorSmartphone className="size-3.5" />
      <span className="truncate">{group.host.host.label}</span>
      <ConnDot state={st} />
    </div>
  )
}

function Group({
  g,
  route,
  hideDone,
  pinned,
  onPin,
  order,
}: {
  g: ProjectGroup
  route: Route
  hideDone: boolean
  pinned: boolean
  onPin: () => void
  order: Picked[]
}) {
  const key = `${g.host.host.hostId}:${g.path}`
  const [folded, setFolded] = useLocal<boolean>(`fold.${key}`, false)
  const [more, setMore] = useState(false)
  const threads = hideDone ? g.threads.filter((s) => !s.done) : g.threads
  if (!g.project && threads.length === 0) return null
  const shown = more ? threads : threads.slice(0, FIRST)
  return (
    <div className="mt-1">
      <div className="group flex h-8 items-center gap-1 rounded-md pl-1 pr-1 text-[13px] text-muted-foreground hover:bg-accent/50">
        <button type="button" className="flex min-w-0 flex-1 items-center gap-1.5" onClick={() => setFolded(!folded)}>
          <ChevronRight className={cn("size-3.5 shrink-0 transition-transform", !folded && "rotate-90")} />
          <FolderGit2 className="size-4 shrink-0" />
          <span className="truncate font-medium text-foreground/90">{g.name}</span>
          {folded && threads.length > 0 && <span className="text-[11px]">{threads.length}</span>}
          {pinned && <Pin className="size-3 shrink-0 text-muted-foreground/70 group-hover:hidden" />}
        </button>
        <Tip content={pinned ? "Unpin" : "Pin to the top"}>
          <button
            type="button"
            onClick={onPin}
            className="hidden size-6 items-center justify-center rounded hover:bg-accent hover:text-foreground group-hover:flex"
          >
            {pinned ? <PinOff className="size-3.5" /> : <Pin className="size-3.5" />}
          </button>
        </Tip>
        <Tip content="New thread here">
          <button
            type="button"
            onClick={() => navigate(newPath(g.host.host.hostId, g.path))}
            className="hidden size-6 items-center justify-center rounded hover:bg-accent hover:text-foreground group-hover:flex"
          >
            <Plus className="size-4" />
          </button>
        </Tip>
      </div>
      {!folded && (
        <div className="ml-3 border-l pl-1.5">
          {shown.map((s) => (
            <ThreadRow
              key={s.id}
              host={g.host}
              s={s}
              active={route.name === "thread" && route.sessionId === s.id && route.hostId === g.host.host.hostId}
              shown={order}
            />
          ))}
          {threads.length === 0 && <p className="px-2 py-1.5 text-xs text-muted-foreground">No threads</p>}
          {threads.length > FIRST && (
            <button
              type="button"
              onClick={() => setMore(!more)}
              className="px-2 py-1 text-xs text-muted-foreground hover:text-foreground"
            >
              {more ? "Show less" : `Show ${threads.length - FIRST} more`}
            </button>
          )}
        </div>
      )}
    </div>
  )
}

export function Sidebar({ route, onClose }: { route: Route; onClose?: () => void }) {
  const { hosts, groups } = useWorkspace()
  const [hideDone, setHideDone] = useLocal("hideDone", false)
  const [pins, setPins] = useLocal<string[]>("pinned", [])
  const keyOf = (g: ProjectGroup) => `${g.host.host.hostId}:${g.path}`
  // pinned projects lead their host's list, in the order they were pinned.
  const order = new Map(hosts.map((h, i) => [h.host.hostId, i]))
  const rank = (g: ProjectGroup) => {
    const p = pins.indexOf(keyOf(g))
    return (order.get(g.host.host.hostId) ?? 0) * 1e6 + (p >= 0 ? p : 1e5)
  }
  const sorted = groups
    .map((g, i) => ({ g, i }))
    .sort((a, b) => rank(a.g) - rank(b.g) || a.i - b.i)
    .map((x) => x.g)
  const shown: Picked[] = sorted.flatMap((g) =>
    (hideDone ? g.threads.filter((t) => !t.done) : g.threads).map((t) => ({ host: g.host, s: t })),
  )
  // a selected thread follows its host's updates, and leaves the selection when it's gone.
  useEffect(() => {
    const live = new Map(shown.map((p) => [`${p.host.host.hostId}\u0000${p.s.id}`, p.s]))
    selection.keep((p) => live.get(`${p.host.host.hostId}\u0000${p.s.id}`) ?? null)
  })
  let lastHost = ""
  return (
    <aside className="flex h-full w-full flex-col bg-sidebar">
      <div className="safe-top flex h-12 shrink-0 items-center gap-1 px-3">
        <button
          type="button"
          onClick={() => navigate("/")}
          className="flex items-center gap-2 font-semibold tracking-tight"
        >
          <Logo />
          arco
        </button>
        <span className="flex-1" />
        <Tip content={hideDone ? "Show done threads" : "Hide done threads"}>
          <Button variant="ghost" size="icon-sm" onClick={() => setHideDone(!hideDone)}>
            {hideDone ? <EyeOff /> : <Eye />}
          </Button>
        </Tip>
        {onClose && (
          <Button variant="ghost" size="icon-sm" onClick={onClose}>
            <PanelLeftClose />
          </Button>
        )}
      </div>
      <div className="flex flex-col gap-0.5 px-2">
        <button
          type="button"
          onClick={() => navigate(newPath())}
          className={cn(
            "flex h-8 items-center gap-2 rounded-md px-2 text-[13px] hover:bg-accent/60",
            route.name === "new" && "bg-accent",
          )}
        >
          <SquarePen className="size-4 text-muted-foreground" />
          New thread
        </button>
        <button
          type="button"
          onClick={openPalette}
          className="flex h-8 items-center gap-2 rounded-md px-2 text-[13px] text-muted-foreground hover:bg-accent/60"
        >
          <Search className="size-4" />
          <span className="flex-1 text-left">Search</span>
          <Kbd>{MOD}K</Kbd>
        </button>
        {(
          [
            ["pulls", "Pull requests", GitPullRequest],
            ["issues", "Issues", CircleDot],
            ["runs", "Runs", Workflow],
            ["activity", "Activity", History],
          ] as const
        ).map(([id, label, Icon]) => (
          <button
            key={id}
            type="button"
            onClick={() => navigate(`/${id}`)}
            className={cn(
              "flex h-8 items-center gap-2 rounded-md px-2 text-[13px] text-muted-foreground hover:bg-accent/60 hover:text-foreground",
              route.name === id && "bg-accent text-foreground",
            )}
          >
            <Icon className="size-4" />
            {label}
          </button>
        ))}
      </div>
      <nav className="mt-2 min-h-0 flex-1 overflow-y-auto px-2 pb-4">
        {sorted.map((g) => {
          const header = hosts.length > 1 && g.host.host.hostId !== lastHost
          lastHost = g.host.host.hostId
          return (
            <div key={`${g.host.host.hostId}:${g.path}`}>
              {header && <HostHeader group={g} />}
              <Group
                g={g}
                route={route}
                hideDone={hideDone}
                pinned={pins.includes(keyOf(g))}
                order={shown}
                onPin={() =>
                  setPins(pins.includes(keyOf(g)) ? pins.filter((k) => k !== keyOf(g)) : [...pins, keyOf(g)])
                }
              />
            </div>
          )
        })}
        {hosts.length === 0 && (
          <p className="px-2 py-4 text-sm text-muted-foreground">
            No hosts yet. Run arco pair on one and open its link.
          </p>
        )}
      </nav>
      <SelectionBar />
      <div className="safe-bottom flex shrink-0 items-center gap-1 border-t px-2 py-2">
        <button
          type="button"
          onClick={() => navigate("/settings")}
          className={cn(
            "flex h-8 flex-1 items-center gap-2 rounded-md px-2 text-[13px] text-muted-foreground hover:bg-accent/60 hover:text-foreground",
            route.name === "settings" && "bg-accent text-foreground",
          )}
        >
          <Settings className="size-4" />
          Settings
        </button>
        {hosts.length === 1 && <HostStatus />}
      </div>
    </aside>
  )
}

function HostStatus() {
  const { hosts } = useWorkspace()
  const h = hosts[0]!
  const st = useObservable(h.conn.state)
  return (
    <span className="flex items-center gap-1.5 px-2 text-xs text-muted-foreground">
      <ConnDot state={st} />
      <span className="max-w-28 truncate">{h.host.label}</span>
    </span>
  )
}

export function Logo({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 512 512" className={cn("size-5", className)} aria-hidden="true">
      <rect width="512" height="512" rx="112" className="fill-foreground" />
      <path
        d="M128 352c0-88 56-160 128-160s128 72 128 160"
        fill="none"
        className="stroke-background"
        strokeWidth="44"
        strokeLinecap="round"
      />
      <circle cx="256" cy="352" r="30" className="fill-background" />
    </svg>
  )
}
