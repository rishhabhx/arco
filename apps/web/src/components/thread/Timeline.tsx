/**
 * a chat's timeline: the user's messages, the agent's replies, its work folded between them, approvals waiting,
 * and where each turn ended. it follows the bottom while you're there, and offers a way back when you're not.
 */
import type { ChatItem } from "@arco/core/chat/types"
import { ArrowDown, FileDiff, GitFork, Pencil, Quote, ShieldAlert } from "lucide-react"
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react"
import { Button } from "../../ui/button.tsx"
import { cn } from "../../ui/cn.ts"
import { Tip } from "../../ui/tooltip.tsx"
import { CopyButton } from "./CodeBlock.tsx"
import { FindBar } from "./FindBar.tsx"
import { Markdown } from "./Markdown.tsx"
import { WorkGroup } from "./WorkGroup.tsx"
import { compactCount } from "../../lib/format.ts"

type Step = Extract<ChatItem, { kind: "tool" | "thinking" }>
type Row = { kind: "item"; item: ChatItem } | { kind: "work"; id: string; steps: Step[] }

export function rowsOf(items: ChatItem[]): Row[] {
  const rows: Row[] = []
  for (const it of items) {
    if (it.rewound || it.withdrawn) continue
    if (it.kind === "user" && it.queued) continue
    if (it.kind === "tool" || it.kind === "thinking") {
      const last = rows[rows.length - 1]
      if (last?.kind === "work") last.steps.push(it)
      else rows.push({ kind: "work", id: `w-${it.id}`, steps: [it] })
    } else rows.push({ kind: "item", item: it })
  }
  return rows
}

export interface TimelineActions {
  answer: (item: string, allow: boolean, always?: boolean) => void
  edit: (item: Extract<ChatItem, { kind: "user" }>) => void
  fork: (item: string) => void
  canWrite: boolean
}

function UserRow({ it, act }: { it: Extract<ChatItem, { kind: "user" }>; act: TimelineActions }) {
  return (
    <div className="group flex flex-col items-end">
      <div className="max-w-[85%] whitespace-pre-wrap break-words rounded-2xl rounded-br-md border bg-card px-3.5 py-2 text-[0.9rem] shadow-xs">
        {it.text}
      </div>
      <div className="mt-1 flex h-6 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100">
        <CopyButton text={it.text} />
        {act.canWrite && (
          <Tip content="Edit from here">
            <button
              type="button"
              onClick={() => act.edit(it)}
              className="inline-flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <Pencil className="size-3.5" />
            </button>
          </Tip>
        )}
      </div>
    </div>
  )
}

function AssistantRow({
  it,
  act,
  last,
}: {
  it: Extract<ChatItem, { kind: "assistant" }>
  act: TimelineActions
  last: boolean
}) {
  return (
    <div className="group">
      <Markdown text={it.text} streaming={it.streaming} />
      {it.streaming && it.text === "" && <span className="shimmer text-sm">Writing</span>}
      {!it.streaming && (
        <div
          className={cn(
            "mt-1 flex h-6 items-center gap-0.5 transition-opacity",
            !last && "opacity-0 group-hover:opacity-100",
          )}
        >
          <CopyButton text={it.text} />
          {act.canWrite && (
            <Tip content="Fork from this reply">
              <button
                type="button"
                onClick={() => act.fork(it.id)}
                className="inline-flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <GitFork className="size-3.5" />
              </button>
            </Tip>
          )}
        </div>
      )}
    </div>
  )
}

function ApprovalRow({ it, act }: { it: Extract<ChatItem, { kind: "approval" }>; act: TimelineActions }) {
  const pending = it.status === "pending"
  return (
    <div className={cn("rounded-xl border p-3", pending ? "border-warning/50 bg-warning/5" : "opacity-70")}>
      <div className="flex items-center gap-2 text-sm font-medium">
        <ShieldAlert className={cn("size-4", pending ? "text-warning" : "text-muted-foreground")} />
        {pending ? `Allow ${it.tool}?` : `${it.tool}: ${it.status}`}
      </div>
      {it.detail && (
        <pre className="mt-2 max-h-56 overflow-auto rounded-md bg-code p-2 font-mono text-xs whitespace-pre-wrap">
          {it.detail}
        </pre>
      )}
      {pending && act.canWrite && (
        <div className="mt-3 flex flex-wrap gap-2">
          <Button variant="primary" onClick={() => act.answer(it.id, true)}>
            Allow
          </Button>
          {it.canAlways && (
            <Button variant="outline" onClick={() => act.answer(it.id, true, true)}>
              Always allow
            </Button>
          )}
          <Button variant="ghost" onClick={() => act.answer(it.id, false)}>
            Deny
          </Button>
        </div>
      )}
    </div>
  )
}

function seconds(ms: number) {
  const s = Math.round(ms / 1000)
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`
}

function TurnRow({ it, onChanges }: { it: Extract<ChatItem, { kind: "turn" }>; onChanges?: (at: number) => void }) {
  const parts = [it.model ?? it.agent, seconds(it.durationMs)]
  if (it.tokens) parts.push(`${compactCount(it.tokens.input + it.tokens.output)} tokens`)
  if (it.costUSD != null) parts.push(`$${it.costUSD.toFixed(it.costUSD < 1 ? 3 : 2)}`)
  return (
    <div className="flex items-center gap-2 text-[11px] text-muted-foreground/80">
      {it.end !== "completed" && <span className="rounded bg-muted px-1.5 py-0.5 text-foreground/70">{it.end}</span>}
      <span>{parts.join(" · ")}</span>
      {onChanges && (
        <button
          type="button"
          onClick={() => onChanges(it.at)}
          className="inline-flex items-center gap-1 rounded px-1 hover:bg-accent hover:text-foreground"
        >
          <FileDiff className="size-3" /> Changes
        </button>
      )}
    </div>
  )
}

function NoticeRow({ it }: { it: Extract<ChatItem, { kind: "notice" }> }) {
  return (
    <div className="flex items-center gap-3 py-1 text-xs text-muted-foreground">
      <span className="h-px flex-1 bg-border" />
      <span className={cn("max-w-[80%] text-center", it.tone === "error" && "text-destructive")}>{it.text}</span>
      <span className="h-px flex-1 bg-border" />
    </div>
  )
}

export function Timeline({
  items,
  running,
  act,
  header,
  zen,
  seen,
  finding,
  onCloseFind,
  onQuote,
  onTurnChanges,
}: {
  items: ChatItem[]
  running: boolean
  act: TimelineActions
  header?: ReactNode
  /** hide the agent's work, leaving what was said. */
  zen?: boolean
  /** the last item seen on the previous visit: a "New" line goes after it. */
  seen?: string | null
  finding?: boolean
  onCloseFind?: () => void
  /** a selection in the agent's words, to quote in the composer. */
  onQuote?: (text: string) => void
  /** a turn's "Changes": opens what that turn changed. */
  onTurnChanges?: (at: number) => void
}) {
  const box = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const atBottom = useRef(true)
  const [away, setAway] = useState(false)
  const [pick, setPick] = useState<{ text: string; x: number; y: number } | null>(null)
  const all = rowsOf(items)
  const rows = zen ? all.filter((r, i) => r.kind !== "work" || (running && i === all.length - 1)) : all
  const lastAssistant = [...rows].reverse().find((r) => r.kind === "item" && r.item.kind === "assistant")
  // the "New" line: after the row holding the last item seen, when something came after it.
  const seenAt = seen
    ? rows.findIndex((r) => (r.kind === "work" ? r.steps.some((x) => x.id === seen) : r.item.id === seen))
    : -1
  const newAt = seenAt >= 0 && seenAt < rows.length - 1 ? seenAt + 1 : -1

  useLayoutEffect(() => {
    const el = box.current
    if (el && atBottom.current) el.scrollTop = el.scrollHeight
  })
  useEffect(() => {
    const el = box.current
    if (!el) return
    const onScroll = () => {
      const near = el.scrollHeight - el.scrollTop - el.clientHeight < 80
      atBottom.current = near
      setAway(!near)
    }
    el.addEventListener("scroll", onScroll, { passive: true })
    return () => el.removeEventListener("scroll", onScroll)
  }, [])
  useEffect(() => {
    if (!onQuote) return
    const up = () => {
      const sel = window.getSelection()
      const text = sel?.toString().trim() ?? ""
      const el = box.current
      if (!sel || !text || !el || !content.current?.contains(sel.anchorNode)) return setPick(null)
      const r = sel.getRangeAt(0).getBoundingClientRect()
      const b = el.getBoundingClientRect()
      setPick({ text, x: r.left + r.width / 2 - b.left, y: r.top - b.top + el.scrollTop })
    }
    document.addEventListener("mouseup", up)
    return () => document.removeEventListener("mouseup", up)
  }, [onQuote])

  const row = (r: Row, i: number) => {
    if (r.kind === "work") return <WorkGroup key={r.id} steps={r.steps} live={running && i === rows.length - 1} />
    const it = r.item
    switch (it.kind) {
      case "user":
        return <UserRow key={it.id} it={it} act={act} />
      case "assistant":
        return <AssistantRow key={it.id} it={it} act={act} last={r === lastAssistant && !running} />
      case "approval":
        return <ApprovalRow key={it.id} it={it} act={act} />
      case "turn":
        return <TurnRow key={it.id} it={it} onChanges={onTurnChanges} />
      case "notice":
        return <NoticeRow key={it.id} it={it} />
      default:
        return null
    }
  }

  const tail = rows[rows.length - 1]
  const quiet =
    running &&
    !(tail?.kind === "work") &&
    !(tail?.kind === "item" && tail.item.kind === "assistant" && tail.item.streaming)
  return (
    <div className="relative min-h-0 flex-1">
      {finding && onCloseFind && <FindBar root={content} onClose={onCloseFind} />}
      <div ref={box} className="relative h-full overflow-y-auto">
        {pick && onQuote && (
          <button
            type="button"
            style={{ left: pick.x, top: pick.y - 36 }}
            onMouseDown={(e) => {
              e.preventDefault()
              onQuote(pick.text)
              setPick(null)
              window.getSelection()?.removeAllRanges()
            }}
            className="absolute z-10 flex h-7 -translate-x-1/2 items-center gap-1.5 rounded-md border bg-popover px-2 text-xs shadow-md hover:bg-accent"
          >
            <Quote className="size-3.5" /> Quote
          </button>
        )}
        <div ref={content} className="mx-auto flex w-full max-w-3xl flex-col gap-4 px-4 pb-8 pt-6 sm:px-6">
          {header}
          {rows.flatMap((r, i) => [
            i === newAt ? (
              <div key="new-line" className="flex items-center gap-3 text-[11px] font-medium text-primary">
                <span className="h-px flex-1 bg-primary/40" />
                New
                <span className="h-px flex-1 bg-primary/40" />
              </div>
            ) : null,
            row(r, i),
          ])}
          {quiet && <span className="shimmer text-[13px]">Working</span>}
        </div>
      </div>
      {away && (
        <Button
          variant="outline"
          size="sm"
          className="absolute bottom-3 left-1/2 -translate-x-1/2 bg-popover shadow-md"
          onClick={() => {
            const el = box.current
            if (el) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" })
          }}
        >
          <ArrowDown /> Latest
        </Button>
      )}
    </div>
  )
}
