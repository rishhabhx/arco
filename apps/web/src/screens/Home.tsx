/** every session on every host this device is paired with, the ones waiting on you first. */
import type { SessionInfo } from "@arco/core/types"
import type { HostRecord } from "@arco/client"
import { useEffect, useState } from "react"
import { navigate, sessionPath } from "../router.ts"
import { catalog, useAllSessions, useObservable } from "../state.ts"
import { ago, Button, ConnBadge, Dot, Header, type Need, needOf, statusText } from "../ui.tsx"

const ORDER: Need[] = ["you", "working", "idle", "done"]
const TITLES: Record<Need, string> = { you: "Needs you", working: "Working", idle: "Idle", done: "Done" }

function HostBadge({ hostId }: { hostId: string }) {
  const h = catalog.get(hostId)
  const state = useObservable(h!.conn.state)
  return <ConnBadge state={state} label={h!.host.label} />
}

function Row({ host, s }: { host: HostRecord; s: SessionInfo }) {
  const need = needOf(s)
  return (
    <button
      type="button"
      onClick={() => navigate(sessionPath(host.hostId, s.id))}
      className="flex w-full items-start gap-3 border-b border-zinc-900 px-4 py-3 text-left hover:bg-zinc-900/60 active:bg-zinc-900"
    >
      <span className="pt-1.5">
        <Dot need={need} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-baseline gap-2">
          <span className="truncate font-medium text-zinc-100">{s.title || s.prompt || s.id}</span>
          <span className="ml-auto shrink-0 text-xs text-zinc-500">{ago(s.lastActivityAt ?? s.updatedAt)}</span>
        </span>
        <span className="mt-0.5 flex flex-wrap gap-x-2 text-xs text-zinc-400">
          <span className={need === "you" ? "text-amber-300" : ""}>{statusText(s)}</span>
          <span>{s.agent}</span>
          {s.branch && <span className="truncate">⎇ {s.branch}</span>}
          <span className="text-zinc-500">{host.label}</span>
        </span>
      </span>
    </button>
  )
}

export function Home() {
  const { hosts, lists } = useAllSessions()
  const [, tick] = useState(0)
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 30_000)
    return () => clearInterval(t)
  }, [])
  const rows = hosts.flatMap((h, i) => (lists[i]?.sessions ?? []).map((s) => ({ host: h.host, s })))
  const groups = ORDER.map((need) => ({ need, rows: rows.filter((r) => needOf(r.s) === need) })).filter(
    (g) => g.rows.length,
  )
  const stale = hosts.some((h, i) => h.conn.phase !== "live" && (lists[i]?.sessions.length ?? 0) > 0)

  return (
    <div className="flex min-h-full flex-col">
      <Header>
        <span className="font-semibold tracking-tight">arco</span>
        <span className="ml-auto">
          <Button onClick={() => navigate("/add")}>Add host</Button>
        </span>
      </Header>
      {hosts.length > 0 && (
        <div className="flex flex-wrap gap-2 px-4 py-2">
          {hosts.map((h) => (
            <HostBadge key={h.host.hostId} hostId={h.host.hostId} />
          ))}
        </div>
      )}
      {stale && (
        <p className="mx-4 mb-2 rounded-lg bg-amber-950/40 px-3 py-2 text-xs text-amber-200">
          Some hosts aren't connected: their sessions are as last seen, not live.
        </p>
      )}
      {hosts.length === 0 ? (
        <div className="m-auto max-w-sm px-6 text-center text-sm text-zinc-400">
          <p className="mb-2 text-base text-zinc-200">No hosts yet.</p>
          <p>
            On the machine your agents run on, run <code className="text-emerald-300">arco pair</code> and open its link
            here.
          </p>
        </div>
      ) : rows.length === 0 ? (
        <p className="m-auto text-sm text-zinc-500">No sessions. Start one on a host: arco new "…"</p>
      ) : (
        groups.map((g) => (
          <section key={g.need}>
            <h2 className="px-4 pb-1 pt-4 text-xs font-semibold uppercase tracking-wider text-zinc-500">
              {TITLES[g.need]} · {g.rows.length}
            </h2>
            {g.rows.map((r) => (
              <Row key={`${r.host.hostId}/${r.s.id}`} host={r.host} s={r.s} />
            ))}
          </section>
        ))
      )}
    </div>
  )
}
