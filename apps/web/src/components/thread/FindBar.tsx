/**
 * find in a thread (mod+F): every match highlighted in place (the CSS highlight API, so the DOM isn't touched), the
 * current one scrolled to; Enter and Shift+Enter move between them.
 */
import { ChevronDown, ChevronUp, X } from "lucide-react"
import { type RefObject, useEffect, useRef, useState } from "react"
import { Button } from "../../ui/button.tsx"

const supported = typeof CSS !== "undefined" && "highlights" in CSS

function rangesIn(root: HTMLElement, q: string): Range[] {
  const out: Range[] = []
  if (!q) return out
  const needle = q.toLowerCase()
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  for (let n = walk.nextNode(); n; n = walk.nextNode()) {
    const text = n.textContent?.toLowerCase() ?? ""
    for (let i = text.indexOf(needle); i >= 0; i = text.indexOf(needle, i + needle.length)) {
      const r = document.createRange()
      r.setStart(n, i)
      r.setEnd(n, i + needle.length)
      out.push(r)
      if (out.length > 2000) return out
    }
  }
  return out
}

export function FindBar({ root, onClose }: { root: RefObject<HTMLElement | null>; onClose: () => void }) {
  const [q, setQ] = useState("")
  const [at, setAt] = useState(0)
  const [count, setCount] = useState(0)
  const ranges = useRef<Range[]>([])
  const input = useRef<HTMLInputElement>(null)

  useEffect(() => input.current?.focus(), [])
  useEffect(() => {
    const el = root.current
    if (!el || !supported) return
    const t = setTimeout(() => {
      ranges.current = rangesIn(el, q)
      setCount(ranges.current.length)
      setAt(0)
      CSS.highlights.set("find", new Highlight(...ranges.current))
    }, 80)
    return () => clearTimeout(t)
  }, [q, root])
  // biome-ignore lint/correctness/useExhaustiveDependencies: the current match moves with the count too
  useEffect(() => {
    const r = ranges.current[at]
    if (!supported) return
    if (r) {
      CSS.highlights.set("find-current", new Highlight(r))
      r.startContainer.parentElement?.scrollIntoView({ block: "center" })
    } else CSS.highlights.delete("find-current")
  }, [at, count])
  useEffect(
    () => () => {
      if (!supported) return
      CSS.highlights.delete("find")
      CSS.highlights.delete("find-current")
    },
    [],
  )
  const move = (d: number) => count && setAt((a) => (a + d + count) % count)
  return (
    <div className="absolute right-4 top-2 z-10 flex items-center gap-1 rounded-lg border bg-popover p-1 shadow-md">
      <input
        ref={input}
        value={q}
        onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault()
            move(e.shiftKey ? -1 : 1)
          } else if (e.key === "Escape") {
            e.preventDefault()
            onClose()
          }
        }}
        placeholder={supported ? "Find in thread" : "This browser can't highlight matches"}
        className="h-7 w-48 bg-transparent px-2 text-sm outline-none"
      />
      <span className="w-14 text-center text-xs text-muted-foreground tabular-nums">
        {q ? `${count ? at + 1 : 0}/${count}` : ""}
      </span>
      <Button variant="ghost" size="icon-sm" onClick={() => move(-1)} disabled={!count}>
        <ChevronUp />
      </Button>
      <Button variant="ghost" size="icon-sm" onClick={() => move(1)} disabled={!count}>
        <ChevronDown />
      </Button>
      <Button variant="ghost" size="icon-sm" onClick={onClose}>
        <X />
      </Button>
    </div>
  )
}
