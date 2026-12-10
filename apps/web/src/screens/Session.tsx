/** one session on one host: its chat if it's a chat, its terminal otherwise. */
import { navigate } from "../router.ts"
import { catalog, useAllSessions, useObservable } from "../state.ts"
import { ConnBadge, Dot, Header, needOf, statusText } from "../ui.tsx"
import { Chat } from "./Chat.tsx"
import { lazy, Suspense } from "react"

// xterm is most of the app's weight: loaded when a terminal is first opened.
const Terminal = lazy(() => import("./Terminal.tsx").then((m) => ({ default: m.Terminal })))

export function Session({ hostId, sessionId }: { hostId: string; sessionId: string }) {
  useAllSessions()
  const h = catalog.get(hostId)
  if (!h) {
    return (
      <div className="m-auto p-8 text-center text-sm text-zinc-400">
        <p className="mb-4">This device isn't paired with that host.</p>
        <button type="button" className="text-emerald-300" onClick={() => navigate("/", true)}>
          Back to sessions
        </button>
      </div>
    )
  }
  return <SessionOn hostId={hostId} sessionId={sessionId} />
}

function SessionOn({ hostId, sessionId }: { hostId: string; sessionId: string }) {
  const h = catalog.get(hostId)!
  const conn = useObservable(h.conn.state)
  const { sessions, synced } = useObservable(h.sessions)
  const s = sessions.find((x) => x.id === sessionId)
  const back = () => (history.length > 1 ? history.back() : navigate("/", true))
  if (!s) {
    return (
      <div className="flex min-h-full flex-col">
        <Header back={back}>
          <span className="truncate">{sessionId}</span>
        </Header>
        <p className="m-auto text-sm text-zinc-500">{synced ? "That session is gone." : "Loading…"}</p>
      </div>
    )
  }
  const chat = s.meta.transport === "chat"
  return (
    <div className="flex h-full flex-col">
      <Header back={back}>
        <Dot need={needOf(s)} />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium">{s.title || s.prompt || s.id}</span>
          <span className="block truncate text-xs text-zinc-400">
            {statusText(s)} · {s.agent}
            {s.branch ? ` · ⎇ ${s.branch}` : ""}
          </span>
        </span>
        <ConnBadge state={conn} label={h.host.label} />
      </Header>
      {chat ? (
        <Chat conn={h.conn} sessionId={s.id} canWrite={h.host.scopes.includes("operate")} />
      ) : (
        <Suspense fallback={<div className="flex-1" />}>
          <Terminal conn={h.conn} session={s} scopes={h.host.scopes} />
        </Suspense>
      )}
    </div>
  )
}
