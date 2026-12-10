/** toasts: what just happened, an undo for a few seconds where it can be undone, errors that stay a little longer. */
import { X } from "lucide-react"
import { useSyncExternalStore } from "react"
import { cn } from "./cn.ts"

interface Toast {
  id: number
  text: string
  tone: "info" | "error" | "success"
  action?: { label: string; run: () => void }
}

let list: Toast[] = []
let next = 1
const fns = new Set<() => void>()
const emit = () => {
  for (const f of fns) f()
}

function dismiss(id: number) {
  list = list.filter((t) => t.id !== id)
  emit()
}

export function toast(text: string, o: { tone?: Toast["tone"]; action?: Toast["action"]; ms?: number } = {}) {
  const t: Toast = { id: next++, text, tone: o.tone ?? "info", action: o.action }
  list = [...list.slice(-3), t]
  emit()
  setTimeout(() => dismiss(t.id), o.ms ?? (t.tone === "error" ? 7000 : t.action ? 5000 : 3000))
}

/** a request's failure as a toast. */
export const toastError = (e: unknown) => toast((e as Error)?.message ?? String(e), { tone: "error" })

export function Toaster() {
  const items = useSyncExternalStore(
    (f) => {
      fns.add(f)
      return () => fns.delete(f)
    },
    () => list,
  )
  return (
    <div className="pointer-events-none fixed bottom-4 left-1/2 z-[70] flex w-[min(26rem,calc(100vw-2rem))] -translate-x-1/2 flex-col gap-2">
      {items.map((t) => (
        <div
          key={t.id}
          role="status"
          className={cn(
            "pointer-events-auto flex items-center gap-3 rounded-lg border bg-popover px-3 py-2 text-sm shadow-lg",
            t.tone === "error" && "border-destructive/40",
          )}
        >
          <span className={cn("flex-1", t.tone === "error" && "text-destructive")}>{t.text}</span>
          {t.action && (
            <button
              type="button"
              className="font-medium text-primary hover:underline"
              onClick={() => {
                t.action?.run()
                dismiss(t.id)
              }}
            >
              {t.action.label}
            </button>
          )}
          <button type="button" className="text-muted-foreground hover:text-foreground" onClick={() => dismiss(t.id)}>
            <X className="size-3.5" />
          </button>
        </div>
      ))}
    </div>
  )
}
