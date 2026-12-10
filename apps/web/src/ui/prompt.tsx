/** askText(): a one-line question in a dialog, as a promise (null when cancelled). */
import { useEffect, useRef, useState, useSyncExternalStore } from "react"
import { Button } from "./button.tsx"
import { Dialog } from "./dialog.tsx"

interface Ask {
  title: string
  /** a sentence under the title: what the answer is for. */
  body?: string
  value: string
  confirm: string
  placeholder?: string
  resolve: (v: string | null) => void
}
let asking: Ask | null = null
const fns = new Set<() => void>()
const emit = () => {
  for (const f of fns) f()
}

export function askText(o: Omit<Ask, "resolve">): Promise<string | null> {
  return new Promise((resolve) => {
    asking?.resolve(null)
    asking = { ...o, resolve }
    emit()
  })
}

export function PromptHost() {
  const a = useSyncExternalStore(
    (f) => {
      fns.add(f)
      return () => fns.delete(f)
    },
    () => asking,
  )
  const [v, setV] = useState("")
  const input = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (a) {
      setV(a.value)
      setTimeout(() => input.current?.select(), 30)
    }
  }, [a])
  const close = (r: string | null) => {
    a?.resolve(r)
    asking = null
    emit()
  }
  return (
    <Dialog open={a != null} onOpenChange={(o) => !o && close(null)} title={a?.title} description={a?.body}>
      <form
        onSubmit={(e) => {
          e.preventDefault()
          close(v)
        }}
      >
        <input
          ref={input}
          value={v}
          placeholder={a?.placeholder}
          onChange={(e) => setV(e.target.value)}
          className="h-9 w-full rounded-[var(--radius-control)] border border-input bg-transparent px-3 text-sm outline-none focus:border-ring"
        />
        <div className="mt-4 flex justify-end gap-2">
          <Button variant="ghost" onClick={() => close(null)}>
            Cancel
          </Button>
          <Button type="submit" variant="primary">
            {a?.confirm}
          </Button>
        </div>
      </form>
    </Dialog>
  )
}
