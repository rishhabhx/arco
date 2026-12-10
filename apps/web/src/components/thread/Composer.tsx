/**
 * the composer: what's typed stays as a draft per thread until it's sent (a failed send keeps it). Enter sends,
 * Shift+Enter is a new line; while a turn runs, Enter queues and mod+Enter steers. ↑ in an empty composer brings
 * back what was sent before. @ and # open mentions.
 */
import { Archive, ArrowUp, AtSign, FileText, GitPullRequest, MessageSquare, Square } from "lucide-react"
import { type KeyboardEvent, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react"
import { promptHistory, rememberPrompt, useLocal } from "../../lib/local.ts"
import { Button } from "../../ui/button.tsx"
import { cn } from "../../ui/cn.ts"
import { Menu, MenuItem, MenuLabel } from "../../ui/menu.tsx"
import { Kbd, MOD } from "../../ui/misc.tsx"
import { Tip } from "../../ui/tooltip.tsx"

export interface Mention {
  kind: "file" | "session" | "pr"
  label: string
  detail: string
  insert: string
}

const touch = typeof window !== "undefined" && window.matchMedia("(pointer: coarse)").matches

export function Composer({
  draftKey,
  onSend,
  running,
  onStop,
  controls,
  above,
  placeholder,
  disabled,
  mentions,
  autoFocus,
  hero,
}: {
  draftKey: string
  onSend: (text: string, o: { steer: boolean }) => Promise<void>
  running?: boolean
  onStop?: () => void
  controls?: ReactNode
  above?: ReactNode
  placeholder?: string
  disabled?: boolean
  mentions?: (sigil: "@" | "#", query: string) => Promise<Mention[]>
  autoFocus?: boolean
  hero?: boolean
}) {
  const [text, setText] = useLocal<string>(`draft.${draftKey}`, "")
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const area = useRef<HTMLTextAreaElement>(null)
  const histIdx = useRef<number | null>(null)
  const [stash, setStash] = useLocal<string[]>("stash", [])
  const [menu, setMenu] = useState<{
    sigil: "@" | "#"
    query: string
    start: number
    items: Mention[]
    at: number
  } | null>(null)

  // biome-ignore lint/correctness/useExhaustiveDependencies: the height follows the text
  useLayoutEffect(() => {
    const el = area.current
    if (!el) return
    el.style.height = "0px"
    el.style.height = `${Math.min(el.scrollHeight, window.innerHeight * 0.4)}px`
  }, [text])
  // biome-ignore lint/correctness/useExhaustiveDependencies: focus again in another thread
  useEffect(() => {
    if (autoFocus && !touch) area.current?.focus()
  }, [autoFocus, draftKey])

  // mentions: the word at the caret, when it starts with @ or #.
  useEffect(() => {
    if (!mentions) return
    const el = area.current
    const caret = el?.selectionStart ?? text.length
    const m = /(^|\s)([@#])([^\s@#]*)$/.exec(text.slice(0, caret))
    if (!m) {
      setMenu(null)
      return
    }
    const sigil = m[2] as "@" | "#"
    const query = m[3] ?? ""
    const start = caret - query.length - 1
    let live = true
    const t = setTimeout(() => {
      mentions(sigil, query)
        .then(
          (items) => live && setMenu(items.length ? { sigil, query, start, items: items.slice(0, 8), at: 0 } : null),
        )
        .catch(() => live && setMenu(null))
    }, 120)
    return () => {
      live = false
      clearTimeout(t)
    }
  }, [text, mentions])

  const insertMention = (m: Mention) => {
    if (!menu) return
    const caret = menu.start + 1 + menu.query.length
    const next = `${text.slice(0, menu.start)}${m.insert} ${text.slice(caret)}`
    setText(next)
    setMenu(null)
    requestAnimationFrame(() => {
      const el = area.current
      if (!el) return
      const pos = menu.start + m.insert.length + 1
      el.focus()
      el.setSelectionRange(pos, pos)
    })
  }

  const send = async (steer: boolean) => {
    const t = text.trim()
    if (!t || sending || disabled) return
    setSending(true)
    setError(null)
    try {
      await onSend(t, { steer })
      rememberPrompt(t)
      setText("")
      histIdx.current = null
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setSending(false)
    }
  }

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (menu) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault()
        const d = e.key === "ArrowDown" ? 1 : -1
        setMenu({ ...menu, at: (menu.at + d + menu.items.length) % menu.items.length })
        return
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault()
        const m = menu.items[menu.at]
        if (m) insertMention(m)
        return
      }
      if (e.key === "Escape") {
        e.preventDefault()
        setMenu(null)
        return
      }
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
      // stash: put this draft aside for later, the composer empty for something else.
      e.preventDefault()
      if (text.trim()) {
        setStash([text, ...stash.filter((x) => x !== text)].slice(0, 20))
        setText("")
      }
      return
    }
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      if (touch && !(e.metaKey || e.ctrlKey)) return
      e.preventDefault()
      void send(Boolean(running && (e.metaKey || e.ctrlKey)))
      return
    }
    if (e.key === "ArrowUp" && (text === "" || histIdx.current !== null)) {
      const hist = promptHistory()
      if (!hist.length) return
      e.preventDefault()
      const i = histIdx.current === null ? hist.length - 1 : Math.max(0, histIdx.current - 1)
      histIdx.current = i
      setText(hist[i] ?? "")
      return
    }
    if (e.key === "ArrowDown" && histIdx.current !== null) {
      e.preventDefault()
      const hist = promptHistory()
      const i = histIdx.current + 1
      if (i >= hist.length) {
        histIdx.current = null
        setText("")
      } else {
        histIdx.current = i
        setText(hist[i] ?? "")
      }
      return
    }
    if (e.key === "Escape" && running && onStop) {
      e.preventDefault()
      onStop()
    }
  }

  return (
    <div className={cn("relative mx-auto w-full max-w-3xl", hero ? "" : "px-3 pb-3 sm:px-6")}>
      {above}
      {menu && (
        <div className="absolute bottom-full left-3 right-3 z-20 mb-2 overflow-hidden rounded-lg border bg-popover p-1 shadow-lg sm:left-6 sm:right-6">
          {menu.items.map((m, i) => {
            const Icon =
              m.kind === "pr"
                ? GitPullRequest
                : m.kind === "session"
                  ? MessageSquare
                  : m.kind === "file"
                    ? FileText
                    : AtSign
            return (
              <button
                key={`${m.kind}:${m.insert}`}
                type="button"
                onMouseDown={(e) => {
                  e.preventDefault()
                  insertMention(m)
                }}
                className={cn(
                  "flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-sm",
                  i === menu.at && "bg-accent",
                )}
              >
                <Icon className="size-4 shrink-0 text-muted-foreground" />
                <span className="truncate">{m.label}</span>
                <span className="ml-auto truncate text-xs text-muted-foreground">{m.detail}</span>
              </button>
            )
          })}
        </div>
      )}
      <div
        className={cn(
          "safe-bottom rounded-2xl border bg-card shadow-sm transition-colors focus-within:border-ring/60",
          disabled && "opacity-70",
        )}
      >
        <textarea
          ref={area}
          value={text}
          onChange={(e) => {
            setText(e.target.value)
            histIdx.current = null
          }}
          onKeyDown={onKey}
          rows={hero ? 3 : 1}
          placeholder={placeholder ?? (running ? "Queue a follow-up…" : "Ask for a change…")}
          className={cn(
            "block w-full resize-none bg-transparent px-4 pt-3 text-[0.9rem] leading-relaxed outline-none focus-visible:outline-none placeholder:text-muted-foreground/70",
            hero ? "min-h-24" : "min-h-11",
          )}
        />
        {error && <p className="px-4 pb-1 text-xs text-destructive">{error}</p>}
        <div className="flex items-center gap-1 px-2 pb-2 pt-1">
          <div className="flex min-w-0 flex-1 items-center gap-0.5">
            {controls}
            {stash.length > 0 && (
              <Menu
                side="top"
                trigger={
                  <button
                    type="button"
                    className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-[13px] text-muted-foreground hover:bg-accent hover:text-foreground"
                  >
                    <Archive className="size-3.5" />
                    {stash.length}
                  </button>
                }
              >
                <MenuLabel>Stashed ({MOD}S puts a draft here)</MenuLabel>
                {stash.map((x) => (
                  <MenuItem
                    key={x}
                    onClick={() => {
                      if (text.trim()) setStash([text, ...stash.filter((y) => y !== x && y !== text)].slice(0, 20))
                      else setStash(stash.filter((y) => y !== x))
                      setText(x)
                      area.current?.focus()
                    }}
                  >
                    <span className="block max-w-72 truncate">{x.split("\n")[0]}</span>
                  </MenuItem>
                ))}
              </Menu>
            )}
          </div>
          {running && (
            <span className="mr-1 hidden items-center gap-1 text-[11px] text-muted-foreground sm:flex">
              <Kbd>{MOD}</Kbd>
              <Kbd>⏎</Kbd> steer
            </span>
          )}
          {running && onStop && (
            <Tip content="Stop (Esc)">
              <Button variant="default" size="icon" className="rounded-full" onClick={onStop}>
                <Square className="!size-3.5 fill-current" />
              </Button>
            </Tip>
          )}
          <Button
            variant="primary"
            size="icon"
            className="rounded-full"
            disabled={!text.trim() || sending || disabled}
            onClick={() => void send(false)}
            aria-label="Send"
          >
            <ArrowUp />
          </Button>
        </div>
      </div>
    </div>
  )
}
