/** a chat session: its items as they come, a composer, and answers to what the agent asks permission for. */
import type { ChatItem } from "@arco/core/chat/types"
import { type Connection, chatStore } from "@arco/client"
import { useEffect, useMemo, useRef, useState } from "react"
import { useObservable } from "../state.ts"
import { Button } from "../ui.tsx"

function Item({ it, answer }: { it: ChatItem; answer: (allow: boolean, always?: boolean) => void }) {
  if (it.rewound || it.withdrawn) return null
  switch (it.kind) {
    case "user":
      return (
        <div className="ml-auto max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-br-sm bg-emerald-900/50 px-3 py-2 text-sm">
          {it.text}
          {it.queued && <span className="ml-2 text-xs text-zinc-400">queued</span>}
        </div>
      )
    case "assistant":
      return (
        <div className="whitespace-pre-wrap text-sm leading-relaxed text-zinc-100">
          {it.text}
          {it.streaming && <span className="ml-0.5 animate-pulse">▍</span>}
        </div>
      )
    case "thinking":
      return (
        <details className="text-xs text-zinc-500">
          <summary>thinking{it.streaming ? "…" : ""}</summary>
          <p className="mt-1 whitespace-pre-wrap">{it.text}</p>
        </details>
      )
    case "tool":
      return (
        <details className="rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-xs">
          <summary className="cursor-pointer">
            <span
              className={
                it.status === "failed" ? "text-red-300" : it.status === "running" ? "text-amber-300" : "text-zinc-400"
              }
            >
              {it.status === "running" ? "◌" : it.status === "failed" ? "✕" : "✓"}
            </span>{" "}
            <span className="font-mono text-zinc-300">{it.name}</span> <span className="text-zinc-400">{it.title}</span>
          </summary>
          {it.output && (
            <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap text-zinc-400">{it.output}</pre>
          )}
        </details>
      )
    case "approval":
      return (
        <div className="rounded-lg border border-amber-800/60 bg-amber-950/30 p-3 text-sm">
          <p className="font-medium text-amber-200">{it.tool}</p>
          <pre className="my-2 max-h-48 overflow-auto whitespace-pre-wrap text-xs text-zinc-300">{it.detail}</pre>
          {it.status === "pending" ? (
            <div className="flex flex-wrap gap-2">
              <Button tone="primary" onClick={() => answer(true)}>
                Allow
              </Button>
              {it.canAlways && <Button onClick={() => answer(true, true)}>Always allow</Button>}
              <Button tone="danger" onClick={() => answer(false)}>
                Deny
              </Button>
            </div>
          ) : (
            <p className="text-xs text-zinc-400">{it.status}</p>
          )}
        </div>
      )
    case "notice":
      return (
        <p className={`text-center text-xs ${it.tone === "error" ? "text-red-300" : "text-zinc-500"}`}>{it.text}</p>
      )
    case "turn":
      return (
        <p className="text-center text-[11px] text-zinc-600">
          {it.agent}
          {it.model ? ` · ${it.model}` : ""} · {Math.round(it.durationMs / 1000)}s
          {it.costUSD != null ? ` · $${it.costUSD.toFixed(3)}` : ""}
          {it.end !== "completed" ? ` · ${it.end}` : ""}
        </p>
      )
  }
}

export function Chat({ conn, sessionId, canWrite }: { conn: Connection; sessionId: string; canWrite: boolean }) {
  const store = useMemo(() => chatStore(conn, sessionId), [conn, sessionId])
  useEffect(() => () => store.close(), [store])
  const view = useObservable(store.state)
  const live = useObservable(conn.state).phase === "live"
  const [text, setText] = useState("")
  const [error, setError] = useState<string | null>(null)
  const end = useRef<HTMLDivElement>(null)
  // biome-ignore lint/correctness/useExhaustiveDependencies: follow the transcript as items come
  useEffect(() => end.current?.scrollIntoView({ block: "end" }), [view.items])

  const send = async () => {
    const t = text.trim()
    if (!t) return
    setError(null)
    try {
      await conn.request("chat.send", { id: sessionId, text: t })
      setText("")
    } catch (e) {
      // not sent: the text stays for the user to send again.
      setError((e as Error).message)
    }
  }
  const answer = (item: string) => (allow: boolean, always?: boolean) =>
    conn.request("chat.answer", { id: sessionId, item, allow, always }).catch((e: Error) => setError(e.message))

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex-1 overflow-y-auto px-4 py-4">
        <div className="mx-auto flex max-w-3xl flex-col gap-3">
          {!view.synced && view.items.length === 0 && <p className="text-center text-sm text-zinc-500">Loading…</p>}
          {view.items.map((it) => (
            <Item key={it.id} it={it} answer={answer(it.id)} />
          ))}
          <div ref={end} />
        </div>
      </div>
      {canWrite && (
        <form
          className="safe-bottom border-t border-zinc-800 bg-[#0b0d10] p-2"
          onSubmit={(e) => {
            e.preventDefault()
            void send()
          }}
        >
          {error && <p className="px-2 pb-1 text-xs text-red-300">{error}</p>}
          <div className="mx-auto flex max-w-3xl items-end gap-2">
            <textarea
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !("ontouchstart" in window)) {
                  e.preventDefault()
                  void send()
                }
              }}
              rows={1}
              placeholder={live ? (view.running ? "Queue a message…" : "Message…") : "Not connected"}
              className="max-h-40 min-h-10 flex-1 resize-none rounded-xl border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm outline-none focus:border-emerald-600"
            />
            {view.running && (
              <Button onClick={() => void conn.request("chat.interrupt", { id: sessionId }).catch(() => {})}>
                Stop
              </Button>
            )}
            <Button type="submit" tone="primary" disabled={!live || !text.trim()}>
              Send
            </Button>
          </div>
        </form>
      )}
    </div>
  )
}
