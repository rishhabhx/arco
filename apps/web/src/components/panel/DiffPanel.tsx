/**
 * what a thread changed: the whole session against where it started (session.diff), or one turn
 * (session.turnDiff). a file list, then each file's hunks; asked again when the session says its changes moved.
 */
import type { HostView } from "@arco/client"
import type { SessionInfo } from "@arco/core/types"
import { ChevronDown, ChevronRight, FileDiff, FlaskConical, MessageSquare, RefreshCw } from "lucide-react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { type DiffFile, parseDiff } from "../../lib/diff.ts"
import { readLocal, useLocal, writeLocal } from "../../lib/local.ts"
import { toast } from "../../ui/toast.tsx"
import { Button } from "../../ui/button.tsx"
import { cn } from "../../ui/cn.ts"
import { Empty, Spinner } from "../../ui/misc.tsx"
import { Tip } from "../../ui/tooltip.tsx"
import { CommentEditor, CommentRow, commentsMessage, type LineComment, lineKey } from "./DiffComments.tsx"
import { DiffStatLabel } from "../StatusIcon.tsx"

interface Turn {
  n: number
  at: number
  note: string | null
  files: number | null
  plus: number | null
  minus: number | null
}

function FileBlock({
  f,
  open,
  toggle,
  anchor,
  comments,
  editing,
  setEditing,
  addComment,
  removeComment,
}: {
  f: DiffFile
  open: boolean
  toggle: () => void
  anchor: string
  comments: LineComment[]
  /** the line being commented on, if it's in this file. */
  editing: string | null
  setEditing: (key: string | null) => void
  addComment: (c: Omit<LineComment, "id">) => void
  removeComment: (id: string) => void
}) {
  return (
    <section id={anchor} className="border-b">
      <button
        type="button"
        onClick={toggle}
        className="sticky top-0 z-[1] flex h-9 w-full items-center gap-2 border-b bg-card/95 px-3 text-left text-[13px] backdrop-blur"
      >
        {open ? <ChevronDown className="size-3.5 shrink-0" /> : <ChevronRight className="size-3.5 shrink-0" />}
        <span className="min-w-0 truncate font-mono text-xs">
          {f.oldPath && <span className="text-muted-foreground">{f.oldPath} → </span>}
          {f.path}
        </span>
        {f.status !== "modified" && (
          <span className="rounded bg-muted px-1.5 text-[10px] uppercase tracking-wide text-muted-foreground">
            {f.status}
          </span>
        )}
        <DiffStatLabel plus={f.plus} minus={f.minus} className="ml-auto" />
      </button>
      {open && (
        <div className="overflow-x-auto font-mono text-[12px] leading-[1.55]">
          {f.status === "binary" && <p className="px-3 py-2 text-muted-foreground">Binary file</p>}
          {f.hunks.map((h, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: hunks are in order and don't move
            <div key={i}>
              <div className="bg-info/5 px-3 py-0.5 text-[11px] text-muted-foreground">{h.header}</div>
              <table className="w-full border-collapse">
                <tbody>
                  {h.lines.flatMap((l, j) => {
                    const side = l.new != null ? "new" : "old"
                    const line = l.new ?? l.old
                    const key = line != null ? lineKey(f.path, side, line) : null
                    const here = key ? comments.filter((c) => lineKey(c.path, c.side, c.line) === key) : []
                    const row = (
                      <tr
                        // biome-ignore lint/suspicious/noArrayIndexKey: lines are in order and don't move
                        key={j}
                        onClick={() => key && setEditing(key)}
                        className={cn(
                          "group/line",
                          key &&
                            "cursor-pointer hover:outline hover:outline-1 hover:-outline-offset-1 hover:outline-ring/40",
                          l.kind === "add" && "bg-diff-add",
                          l.kind === "del" && "bg-diff-del",
                        )}
                      >
                        <td className="w-10 select-none pr-1 text-right align-top text-muted-foreground/60">
                          {l.old ?? ""}
                        </td>
                        <td className="w-10 select-none pr-2 text-right align-top text-muted-foreground/60">
                          {l.new ?? ""}
                        </td>
                        <td
                          className={cn(
                            "w-4 select-none align-top",
                            l.kind === "add"
                              ? "text-success"
                              : l.kind === "del"
                                ? "text-destructive"
                                : "text-transparent",
                          )}
                        >
                          {l.kind === "add" ? "+" : l.kind === "del" ? "−" : " "}
                        </td>
                        <td className="whitespace-pre pr-4">{l.text || " "}</td>
                      </tr>
                    )
                    return [
                      row,
                      ...here.map((c) => <CommentRow key={c.id} c={c} onRemove={() => removeComment(c.id)} />),
                      ...(key && editing === key && line != null
                        ? [
                            <CommentEditor
                              key="editor"
                              onCancel={() => setEditing(null)}
                              onSave={(text) => {
                                addComment({ path: f.path, side, line, code: l.text, text: text.trim() })
                                setEditing(null)
                              }}
                            />,
                          ]
                        : []),
                    ]
                  })}
                </tbody>
              </table>
            </div>
          ))}
        </div>
      )}
    </section>
  )
}

/** tests, by the usual names: a folder of them, or a file named as one. */
export const isTestPath = (p: string) =>
  /(^|\/)(__tests__|tests?|spec|specs|e2e)\//i.test(p) ||
  /\.(test|spec)\.[a-z0-9]+$/i.test(p) ||
  /(_test\.(go|py|rb|exs?)|Tests?\.(cs|java|kt|swift))$/.test(p) ||
  /(^|\/)test_[^/]+\.py$/.test(p)

export function DiffPanel({ host, s, focusAt }: { host: HostView; s: SessionInfo; focusAt?: number | null }) {
  const [turn, setTurn] = useState<number | null>(null)
  const [hideTests, setHideTests] = useLocal("diff.hideTests", false)
  const [comments, setComments] = useLocal<LineComment[]>(`review.${host.host.hostId}.${s.id}`, [])
  const [editing, setEditing] = useState<string | null>(null)
  const toMessage = () => {
    const key = `draft.${host.host.hostId}.${s.id}`
    const now = readLocal<string>(key, "")
    writeLocal(key, `${now ? `${now}\n\n` : ""}${commentsMessage(comments)}`)
    setComments([])
    toast("Comments added to your message")
  }
  const [turns, setTurns] = useState<Turn[]>([])
  const [data, setData] = useState<{ patch: string; truncated: boolean; held?: string[] } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [closed, setClosed] = useState<Set<string>>(new Set())
  const scroller = useRef<HTMLDivElement>(null)
  const changedAt = (s.meta.changed as { at?: number } | undefined)?.at ?? 0

  const load = useCallback(() => {
    setLoading(true)
    setError(null)
    const req =
      turn === null
        ? host.conn.request("session.diff", { id: s.id })
        : host.conn.request("session.turnDiff", { id: s.id, n: turn })
    req
      .then((r: any) => setData({ patch: r.patch, truncated: r.truncated, held: r.held }))
      .catch((e: Error) => setError(e.message))
      .finally(() => setLoading(false))
  }, [host, s.id, turn])

  // biome-ignore lint/correctness/useExhaustiveDependencies: asked again when the session's changes move
  useEffect(load, [load, changedAt, s.lastActivityAt])
  // biome-ignore lint/correctness/useExhaustiveDependencies: the turns are asked again as the thread moves
  useEffect(() => {
    host.conn
      .request("session.turns", { id: s.id })
      .then((t) => setTurns(t as Turn[]))
      .catch(() => setTurns([]))
  }, [host, s.id, s.lastActivityAt])

  // a turn asked for from the chat: the first whose changes were taken at or after it ended.
  useEffect(() => {
    const known = turns.filter((x) => x.files !== null)
    if (!focusAt || !known.length) return
    setTurn((known.find((x) => x.at >= focusAt - 2000) ?? known[known.length - 1]!).n)
  }, [focusAt, turns])

  const all = useMemo(() => (data ? parseDiff(data.patch) : []), [data])
  const tests = all.filter((f) => isTestPath(f.path)).length
  const files = hideTests ? all.filter((f) => !isTestPath(f.path)) : all
  const plus = files.reduce((n, f) => n + f.plus, 0)
  const minus = files.reduce((n, f) => n + f.minus, 0)

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-10 shrink-0 items-center gap-2 border-b px-3">
        <select
          value={turn ?? ""}
          onChange={(e) => setTurn(e.target.value === "" ? null : Number(e.target.value))}
          className="h-7 max-w-48 rounded-md border border-input bg-transparent px-2 text-[13px] outline-none"
        >
          <option value="">All changes</option>
          {turns
            .filter((t) => t.files !== null)
            .map((t) => (
              <option key={t.n} value={t.n}>
                Turn {t.n}
                {t.files != null ? ` · ${t.files} files` : ""}
              </option>
            ))}
        </select>
        {files.length > 0 && (
          <span className="text-xs text-muted-foreground">
            {files.length} {files.length === 1 ? "file" : "files"} · <DiffStatLabel plus={plus} minus={minus} />
          </span>
        )}
        <span className="flex-1" />
        {tests > 0 && (
          <Tip content={hideTests ? `Show ${tests} test ${tests === 1 ? "file" : "files"}` : "Hide test files"}>
            <Button variant={hideTests ? "outline" : "ghost"} size="icon-sm" onClick={() => setHideTests(!hideTests)}>
              <FlaskConical />
            </Button>
          </Tip>
        )}
        {loading && <Spinner className="size-3.5" />}
        <Tip content="Refresh">
          <Button variant="ghost" size="icon-sm" onClick={load}>
            <RefreshCw />
          </Button>
        </Tip>
      </div>
      {files.length > 1 && (
        <div className="max-h-40 shrink-0 overflow-y-auto border-b py-1">
          {files.map((f, i) => (
            <button
              key={f.path}
              type="button"
              onClick={() => scroller.current?.querySelector(`#df-${i}`)?.scrollIntoView({ block: "start" })}
              className="flex h-7 w-full items-center gap-2 px-3 text-left text-xs hover:bg-accent/60"
            >
              <span className="min-w-0 flex-1 truncate font-mono">
                <span className="text-muted-foreground">
                  {f.path.includes("/") ? `${f.path.slice(0, f.path.lastIndexOf("/") + 1)}` : ""}
                </span>
                {f.path.split("/").pop()}
              </span>
              <DiffStatLabel plus={f.plus} minus={f.minus} />
            </button>
          ))}
        </div>
      )}
      <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto">
        {error && <p className="p-4 text-sm text-destructive">{error}</p>}
        {data?.held && data.held.length > 0 && (
          <p className="border-b bg-warning/10 px-3 py-2 text-xs">
            Another program held {data.held.length} file(s); they show as git last had them.
          </p>
        )}
        {comments.length > 0 && (
          <div className="sticky top-0 z-[2] flex items-center gap-2 border-b bg-info/10 px-3 py-1.5 text-xs backdrop-blur">
            <MessageSquare className="size-3.5 text-info" />
            <span className="flex-1">
              {comments.length} {comments.length === 1 ? "comment" : "comments"} on these changes
            </span>
            <Button variant="ghost" size="xs" onClick={() => setComments([])}>
              Discard
            </Button>
            <Button variant="primary" size="xs" onClick={toMessage}>
              Add to message
            </Button>
          </div>
        )}
        {hideTests && tests > 0 && (
          <p className="border-b px-3 py-2 text-xs text-muted-foreground">
            {tests} test {tests === 1 ? "file" : "files"} hidden.
          </p>
        )}
        {!error && data && all.length === 0 && (
          <Empty icon={<FileDiff />} title="No changes yet">
            What the agent changes shows up here.
          </Empty>
        )}
        {files.map((f, i) => (
          <FileBlock
            key={f.path}
            f={f}
            anchor={`df-${i}`}
            open={!closed.has(f.path)}
            comments={comments.filter((c) => c.path === f.path)}
            editing={editing?.startsWith(`${f.path}\u0000`) ? editing : null}
            setEditing={setEditing}
            addComment={(c) =>
              setComments([...comments, { ...c, id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}` }])
            }
            removeComment={(id) => setComments(comments.filter((c) => c.id !== id))}
            toggle={() =>
              setClosed((c) => {
                const n = new Set(c)
                if (n.has(f.path)) n.delete(f.path)
                else n.add(f.path)
                return n
              })
            }
          />
        ))}
        {data?.truncated && (
          <p className="p-3 text-xs text-muted-foreground">The diff was cut short: it's too large to show whole.</p>
        )}
      </div>
    </div>
  )
}
