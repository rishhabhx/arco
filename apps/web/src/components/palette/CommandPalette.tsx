/** the command palette (mod+K): jump to any thread or project, start one, change settings. */
import { Dialog as D } from "@base-ui/react/dialog"
import {
  ChartColumn,
  CircleDot,
  FolderGit2,
  GitPullRequest,
  History,
  Monitor,
  Moon,
  Plus,
  Search,
  Settings,
  Smartphone,
  SquarePen,
  Sun,
  UserRound,
  Workflow,
} from "lucide-react"
import { type ReactNode, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import { titleOf } from "../../lib/session.ts"
import { setTheme } from "../../lib/theme.ts"
import { navigate, newPath, threadPath } from "../../router.ts"
import { useWorkspace } from "../../state.ts"
import { cn } from "../../ui/cn.ts"
import { Kbd, RelativeTime } from "../../ui/misc.tsx"
import { StatusIcon } from "../StatusIcon.tsx"

let open = false
const fns = new Set<() => void>()
const set = (v: boolean) => {
  open = v
  for (const f of fns) f()
}
export const openPalette = () => set(true)

interface Entry {
  id: string
  group: string
  label: string
  detail?: string
  icon: ReactNode
  right?: ReactNode
  run: () => void
  words: string
}

function matches(e: Entry, q: string) {
  if (!q) return true
  const hay = e.words.toLowerCase()
  return q
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((w) => hay.includes(w))
}

export function CommandPalette() {
  const isOpen = useSyncExternalStore(
    (f) => {
      fns.add(f)
      return () => fns.delete(f)
    },
    () => open,
  )
  const [q, setQ] = useState("")
  const [at, setAt] = useState(0)
  const list = useRef<HTMLDivElement>(null)
  const { threads, groups } = useWorkspace()

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault()
        set(!open)
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [])
  useEffect(() => {
    if (isOpen) {
      setQ("")
      setAt(0)
    }
  }, [isOpen])

  const entries = useMemo<Entry[]>(() => {
    const go = (fn: () => void) => () => {
      set(false)
      fn()
    }
    const actions: Entry[] = [
      {
        id: "new",
        group: "Actions",
        label: "New thread",
        icon: <SquarePen />,
        run: go(() => navigate(newPath())),
        words: "new thread start create",
      },
      {
        id: "settings",
        group: "Actions",
        label: "Settings",
        icon: <Settings />,
        run: go(() => navigate("/settings")),
        words: "settings preferences",
      },
      {
        id: "pulls",
        group: "Go to",
        label: "Pull requests",
        icon: <GitPullRequest />,
        run: go(() => navigate("/pulls")),
        words: "pull requests pr inbox checks",
      },
      {
        id: "issues",
        group: "Go to",
        label: "Issues",
        icon: <CircleDot />,
        run: go(() => navigate("/issues")),
        words: "issues github bugs tickets",
      },
      {
        id: "runs",
        group: "Go to",
        label: "Runs",
        icon: <Workflow />,
        run: go(() => navigate("/runs")),
        words: "runs pipelines review compare",
      },
      {
        id: "activity",
        group: "Go to",
        label: "Activity",
        icon: <History />,
        run: go(() => navigate("/activity")),
        words: "activity feed reviews merges",
      },
      {
        id: "usage",
        group: "Go to",
        label: "Usage and limits",
        icon: <ChartColumn />,
        run: go(() => navigate("/settings/usage")),
        words: "usage limits tokens cost plan",
      },
      {
        id: "accounts",
        group: "Go to",
        label: "Accounts",
        icon: <UserRound />,
        run: go(() => navigate("/settings/accounts")),
        words: "accounts sign in login",
      },
      {
        id: "devices",
        group: "Go to",
        label: "Devices",
        icon: <Smartphone />,
        run: go(() => navigate("/settings/devices")),
        words: "devices pair phone qr remote",
      },
      {
        id: "add",
        group: "Actions",
        label: "Add a host",
        icon: <Plus />,
        run: go(() => navigate("/add")),
        words: "add host pair machine",
      },
      {
        id: "light",
        group: "Theme",
        label: "Light theme",
        icon: <Sun />,
        run: go(() => setTheme("light")),
        words: "theme light",
      },
      {
        id: "dark",
        group: "Theme",
        label: "Dark theme",
        icon: <Moon />,
        run: go(() => setTheme("dark")),
        words: "theme dark",
      },
      {
        id: "system",
        group: "Theme",
        label: "System theme",
        icon: <Monitor />,
        run: go(() => setTheme("system")),
        words: "theme system auto",
      },
    ]
    const ts: Entry[] = [...threads]
      .sort(
        (a, b) => (b.session.lastActivityAt ?? b.session.updatedAt) - (a.session.lastActivityAt ?? a.session.updatedAt),
      )
      .map(({ host, session: s }) => ({
        id: `t:${host.host.hostId}:${s.id}`,
        group: "Threads",
        label: titleOf(s),
        detail: s.branch ?? s.worktreePath.split(/[\\/]/).pop(),
        icon: <StatusIcon s={s} />,
        right: <RelativeTime at={s.lastActivityAt ?? s.updatedAt} className="text-xs text-muted-foreground" />,
        run: go(() => navigate(threadPath(host.host.hostId, s.id))),
        words: `${titleOf(s)} ${s.prompt ?? ""} ${s.branch ?? ""} ${s.agent} ${s.id}`,
      }))
    const ps: Entry[] = groups
      .filter((g) => g.project)
      .map((g) => ({
        id: `p:${g.host.host.hostId}:${g.path}`,
        group: "New thread in",
        label: g.name,
        detail: g.path,
        icon: <FolderGit2 />,
        run: go(() => navigate(newPath(g.host.host.hostId, g.path))),
        words: `${g.name} ${g.path} project`,
      }))
    return [...actions, ...ts, ...ps]
  }, [threads, groups])

  const shown = useMemo(() => {
    const f = entries.filter((e) => matches(e, q))
    return q ? f.slice(0, 60) : f.filter((e) => e.group !== "Theme").slice(0, 40)
  }, [entries, q])

  useEffect(() => {
    list.current?.querySelector(`[data-i="${at}"]`)?.scrollIntoView({ block: "nearest" })
  }, [at])

  let lastGroup = ""
  return (
    <D.Root open={isOpen} onOpenChange={set}>
      <D.Portal>
        <D.Backdrop className="fixed inset-0 z-40 bg-black/30 transition-opacity duration-100 data-[ending-style]:opacity-0 data-[starting-style]:opacity-0" />
        <D.Popup className="fixed left-1/2 top-[14vh] z-50 flex max-h-[65vh] w-[min(36rem,calc(100vw-1.5rem))] -translate-x-1/2 flex-col overflow-hidden rounded-xl border bg-popover shadow-2xl outline-none transition-all duration-100 data-[ending-style]:scale-[0.98] data-[ending-style]:opacity-0 data-[starting-style]:scale-[0.98] data-[starting-style]:opacity-0">
          <div className="flex items-center gap-2 border-b px-3">
            <Search className="size-4 text-muted-foreground" />
            <input
              autoFocus
              value={q}
              onChange={(e) => {
                setQ(e.target.value)
                setAt(0)
              }}
              onKeyDown={(e) => {
                if (e.key === "ArrowDown") {
                  e.preventDefault()
                  setAt((a) => Math.min(shown.length - 1, a + 1))
                } else if (e.key === "ArrowUp") {
                  e.preventDefault()
                  setAt((a) => Math.max(0, a - 1))
                } else if (e.key === "Enter") {
                  e.preventDefault()
                  shown[at]?.run()
                }
              }}
              placeholder="Search threads, projects, actions…"
              className="h-12 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
            />
            <Kbd>Esc</Kbd>
          </div>
          <div ref={list} className="overflow-y-auto p-1.5">
            {shown.length === 0 && (
              <p className="px-3 py-6 text-center text-sm text-muted-foreground">Nothing matches.</p>
            )}
            {shown.map((e, i) => {
              const head = e.group !== lastGroup
              lastGroup = e.group
              return (
                <div key={e.id}>
                  {head && (
                    <div className="px-2 pb-1 pt-2 text-[11px] font-medium text-muted-foreground">{e.group}</div>
                  )}
                  <button
                    type="button"
                    data-i={i}
                    onMouseMove={() => setAt(i)}
                    onClick={e.run}
                    className={cn(
                      "flex h-9 w-full items-center gap-2.5 rounded-md px-2 text-left text-sm [&_svg]:size-4 [&_svg]:shrink-0 [&_svg]:text-muted-foreground",
                      i === at && "bg-accent",
                    )}
                  >
                    {e.icon}
                    <span className="truncate">{e.label}</span>
                    {e.detail && <span className="min-w-0 truncate text-xs text-muted-foreground">{e.detail}</span>}
                    <span className="ml-auto shrink-0">{e.right}</span>
                  </button>
                </div>
              )
            })}
          </div>
        </D.Popup>
      </D.Portal>
    </D.Root>
  )
}
