/**
 * one thread: a chat's timeline and composer, or an agent's terminal with a line to send it; beside it, the
 * changes or a shell in its folder. the side panel is resizable, and a full-screen sheet on a phone.
 */
import { chatStore, type HostView } from "@arco/client"
import type { ChatItem } from "@arco/core/chat/types"
import type { SessionInfo } from "@arco/core/types"
import { CornerDownLeft, SquareTerminal, Trash2, X } from "lucide-react"
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { readLocal, useLocal, writeLocal } from "../../lib/local.ts"
import { isChat } from "../../lib/session.ts"
import { navigate, threadPath } from "../../router.ts"
import { useObservable } from "../../state.ts"
import { Button } from "../../ui/button.tsx"
import { askText } from "../../ui/prompt.tsx"
import { Empty, Spinner } from "../../ui/misc.tsx"
import { toast, toastError } from "../../ui/toast.tsx"
import { Tip } from "../../ui/tooltip.tsx"
import { DetailsPanel } from "../panel/DetailsPanel.tsx"
import { DiffPanel } from "../panel/DiffPanel.tsx"
import { Composer, type Mention } from "./Composer.tsx"
import { LimitBanner } from "./LimitBanner.tsx"
import { TargetPicker } from "./TargetPicker.tsx"
import { type Panel, ThreadHeader } from "./ThreadHeader.tsx"
import { Timeline } from "./Timeline.tsx"

// xterm is most of the app's weight: loaded when a terminal is first shown.
const TerminalView = lazy(() => import("../panel/TerminalView.tsx"))

function useMentions(host: HostView, id: string) {
  return useCallback(
    (sigil: "@" | "#", query: string) => host.conn.request("chat.mentions", { id, sigil, query }) as Promise<Mention[]>,
    [host, id],
  )
}

function Queued({ items, host, id }: { items: ChatItem[]; host: HostView; id: string }) {
  const queued = items.filter(
    (x): x is Extract<ChatItem, { kind: "user" }> => x.kind === "user" && Boolean(x.queued) && !x.withdrawn,
  )
  if (!queued.length) return null
  return (
    <div className="mb-2 flex flex-col gap-1.5">
      {queued.map((q) => (
        <div
          key={q.id}
          className="flex items-center gap-2 rounded-xl border border-dashed bg-card/60 px-3 py-1.5 text-[13px]"
        >
          <span className="shrink-0 text-xs text-muted-foreground">Queued</span>
          <span className="min-w-0 flex-1 truncate">{q.text}</span>
          <Tip content="Send now (ends the turn under way)">
            <Button
              variant="ghost"
              size="icon-sm"
              onClick={() => host.conn.request("chat.sendNow", { id, item: q.id }).catch(toastError)}
            >
              <CornerDownLeft />
            </Button>
          </Tip>
          <Tip content="Take back">
            <Button
              variant="ghost"
              size="icon-sm"
              onClick={() => host.conn.request("chat.withdraw", { id, item: q.id }).catch(toastError)}
            >
              <Trash2 />
            </Button>
          </Tip>
        </div>
      ))}
    </div>
  )
}

function ChatThread({
  host,
  s,
  zen,
  finding,
  setFinding,
  onTurnChanges,
}: {
  host: HostView
  s: SessionInfo
  zen: boolean
  finding: boolean
  setFinding: (v: boolean) => void
  onTurnChanges: (at: number) => void
}) {
  const store = useMemo(() => chatStore(host.conn, s.id), [host, s.id])
  useEffect(() => () => store.close(), [store])
  const view = useObservable(store.state)
  const live = useObservable(host.conn.state).phase === "live"
  const canWrite = host.host.scopes.includes("operate")
  const mentions = useMentions(host, s.id)
  const running = view.running || s.status === "working"
  const draftKey = `${host.host.hostId}.${s.id}`
  // where the user left off last time: read once as the thread opens, then kept current while it's in front.
  const seenKey = `seen.${draftKey}`
  const [seen] = useState(() => readLocal<string | null>(seenKey, null))
  useEffect(() => {
    const last = view.items[view.items.length - 1]
    if (last && document.visibilityState === "visible") writeLocal(seenKey, last.id)
  }, [view.items, seenKey])

  const act = {
    canWrite,
    answer: (item: string, allow: boolean, always?: boolean) =>
      host.conn.request("chat.answer", { id: s.id, item, allow, always }).catch(toastError),
    edit: async (it: Extract<ChatItem, { kind: "user" }>) => {
      const text = await askText({ title: "Edit and go on from here", value: it.text, confirm: "Send" })
      if (text?.trim()) host.conn.request("chat.rewind", { id: s.id, item: it.id, text: text.trim() }).catch(toastError)
    },
    fork: (item: string) =>
      host.conn
        .request("chat.fork", { id: s.id, item })
        .then((f) => {
          toast("Forked into a new thread")
          navigate(threadPath(host.host.hostId, f.id))
        })
        .catch(toastError),
  }

  return (
    <>
      {!view.synced && view.items.length === 0 ? (
        <div className="flex flex-1 items-center justify-center">
          <Spinner />
        </div>
      ) : view.items.length === 0 ? (
        <div className="flex flex-1">
          <Empty title="A new conversation">Say what you want done.</Empty>
        </div>
      ) : (
        <Timeline
          items={view.items}
          running={running}
          act={act}
          zen={zen}
          seen={seen}
          finding={finding}
          onCloseFind={() => setFinding(false)}
          onTurnChanges={onTurnChanges}
          onQuote={
            canWrite
              ? (text) => {
                  const now = readLocal<string>(`draft.${draftKey}`, "")
                  const quote = text
                    .split("\n")
                    .map((l) => `> ${l}`)
                    .join("\n")
                  writeLocal(`draft.${draftKey}`, `${now ? `${now}\n\n` : ""}${quote}\n\n`)
                }
              : undefined
          }
        />
      )}
      {canWrite && (
        <Composer
          draftKey={draftKey}
          running={running}
          disabled={!live}
          placeholder={!live ? "Not connected: your message waits here" : undefined}
          onStop={() => void host.conn.request("chat.interrupt", { id: s.id }).catch(toastError)}
          onSend={async (text, { steer }) => {
            await host.conn.request("chat.send", { id: s.id, text, steer })
          }}
          mentions={mentions}
          autoFocus
          above={
            <>
              <LimitBanner host={host} s={s} />
              <Queued items={view.items} host={host} id={s.id} />
            </>
          }
          controls={
            view.target && <TargetPicker conn={host.conn} sessionId={s.id} target={view.target} disabled={!live} />
          }
        />
      )}
    </>
  )
}

const ANSWERS = [
  { label: "1", raw: "1" },
  { label: "2", raw: "2" },
  { label: "3", raw: "3" },
  { label: "Enter", raw: "\r" },
  { label: "Esc", raw: "\x1b" },
]

function TerminalThread({ host, s }: { host: HostView; s: SessionInfo }) {
  const typing = host.host.scopes.includes("terminal")
  const operate = host.host.scopes.includes("operate")
  const live = useObservable(host.conn.state).phase === "live"
  const waiting = s.status === "waiting" || s.attention != null
  const shell = s.agent === "shell"
  return (
    <>
      <div className="min-h-0 flex-1 bg-card">
        <Suspense fallback={null}>
          <TerminalView conn={host.conn} sessionId={s.id} typing={typing} />
        </Suspense>
      </div>
      {operate && !shell && (!typing || waiting || s.meta.blocker === "usage limit") && (
        <div className="border-t bg-background px-3 pt-2 sm:px-0">
          <LimitBanner host={host} s={s} />
          {waiting && (
            <div className="mx-auto mb-2 flex w-full max-w-3xl flex-wrap items-center gap-1.5 px-3 sm:px-6">
              <span className="mr-1 text-xs text-muted-foreground">Answer:</span>
              {ANSWERS.map((a) => (
                <Button
                  key={a.label}
                  variant="outline"
                  size="xs"
                  onClick={() => host.conn.request("session.send", { id: s.id, raw: a.raw }).catch(toastError)}
                >
                  {a.label}
                </Button>
              ))}
            </div>
          )}
          {!typing && (
            <Composer
              draftKey={`${host.host.hostId}.${s.id}`}
              disabled={!live}
              placeholder="Send the agent a message…"
              onSend={async (text) => {
                await host.conn.request("session.send", { id: s.id, text, submit: true })
              }}
            />
          )}
        </div>
      )}
    </>
  )
}

/** a shell in the thread's folder, started the first time it's opened and kept with the thread. */
function ShellPanel({ host, s }: { host: HostView; s: SessionInfo }) {
  const typing = host.host.scopes.includes("terminal")
  const kept = typeof s.meta.webShell === "string" ? s.meta.webShell : null
  const [id, setId] = useState<string | null>(kept)
  const [error, setError] = useState<string | null>(null)
  const exists = useObservable(host.sessions).sessions.some((x) => x.id === id)
  useEffect(() => {
    if (!isChat(s) && s.agent === "shell") return
    if (!typing || (id && exists)) return
    let live = true
    host.conn
      .request("session.create", {
        agent: "shell",
        cwd: s.worktreePath,
        worktree: false,
        title: `shell · ${s.title || s.id}`,
        parentId: s.id,
      })
      .then((n) => {
        if (!live) return
        setId(n.id)
        void host.conn.request("session.update", { id: s.id, meta: { webShell: n.id } }).catch(() => {})
      })
      .catch((e: Error) => live && setError(e.message))
    return () => {
      live = false
    }
  }, [host, s, typing, id, exists])
  if (!typing)
    return (
      <Empty icon={<SquareTerminal />} title="No terminal on this device">
        Pair it with --scope full to use a shell here.
      </Empty>
    )
  if (error) return <p className="p-4 text-sm text-destructive">{error}</p>
  if (!id || !exists)
    return (
      <div className="flex flex-1 items-center justify-center">
        <Spinner />
      </div>
    )
  return (
    <Suspense fallback={null}>
      <TerminalView conn={host.conn} sessionId={id} typing />
    </Suspense>
  )
}

export function ThreadView({ host, s, onMenu }: { host: HostView; s: SessionInfo; onMenu?: () => void }) {
  // on a wide screen the panel stays as it was left; on a phone it's a sheet, opened each time.
  const wide = window.matchMedia("(min-width: 768px)").matches
  const [kept, setKept] = useLocal<Panel>(`panel.${s.id}`, null)
  const [sheet, setSheet] = useState<Panel>(null)
  const panel = wide ? kept : sheet
  const setPanel = wide ? setKept : setSheet
  const [width, setWidth] = useLocal<number>("panelWidth", 520)
  const [focusAt, setFocusAt] = useState<number | null>(null)
  const dragging = useRef(false)

  useEffect(() => {
    const move = (e: PointerEvent) => {
      if (!dragging.current) return
      setWidth(Math.max(320, Math.min(window.innerWidth - 420, window.innerWidth - e.clientX)))
    }
    const up = () => {
      dragging.current = false
      document.body.style.cursor = ""
    }
    window.addEventListener("pointermove", move)
    window.addEventListener("pointerup", up)
    return () => {
      window.removeEventListener("pointermove", move)
      window.removeEventListener("pointerup", up)
    }
  }, [setWidth])

  const [zen, setZen] = useLocal("zen", false)
  const [finding, setFinding] = useState(false)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f" && isChat(s)) {
        e.preventDefault()
        setFinding(true)
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [s])
  const chat = isChat(s)
  const showShellPanel = panel === "terminal" && (chat || s.agent !== "shell")
  return (
    <div className="flex h-full min-w-0 flex-1">
      <div className="flex min-w-0 flex-1 flex-col">
        <ThreadHeader
          host={host}
          s={s}
          panel={panel}
          setPanel={setPanel}
          onMenu={onMenu}
          zen={chat ? zen : undefined}
          setZen={setZen}
          onFind={chat ? () => setFinding(true) : undefined}
        />
        {chat ? (
          <ChatThread
            host={host}
            s={s}
            zen={zen}
            finding={finding}
            setFinding={setFinding}
            onTurnChanges={(at) => {
              setFocusAt(at)
              setPanel("diff")
            }}
          />
        ) : (
          <TerminalThread host={host} s={s} />
        )}
      </div>
      {panel && (panel !== "terminal" || showShellPanel) && (
        <>
          <div
            role="separator"
            aria-orientation="vertical"
            onPointerDown={(e) => {
              e.preventDefault()
              dragging.current = true
              document.body.style.cursor = "col-resize"
            }}
            className="hidden w-1 shrink-0 cursor-col-resize bg-border/60 transition-colors hover:bg-primary/40 md:block"
          />
          <aside
            className="fixed inset-0 z-30 flex flex-col bg-background md:static md:z-auto md:shrink-0"
            style={{ width: window.innerWidth >= 768 ? width : undefined }}
          >
            <div className="safe-top flex h-10 shrink-0 items-center gap-1 border-b px-2 md:hidden">
              <span className="flex-1 px-1 text-sm font-medium">
                {panel === "diff" ? "Changes" : panel === "details" ? "Details" : "Terminal"}
              </span>
              <Button variant="ghost" size="icon-sm" onClick={() => setPanel(null)}>
                <X />
              </Button>
            </div>
            {panel === "diff" ? (
              <DiffPanel host={host} s={s} focusAt={focusAt} />
            ) : panel === "details" ? (
              <DetailsPanel host={host} s={s} />
            ) : (
              <ShellPanel host={host} s={s} />
            )}
          </aside>
        </>
      )}
    </div>
  )
}
