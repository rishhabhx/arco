/** modal dialogs (Base UI), and confirm() as a promise. */
import { Dialog as D } from "@base-ui/react/dialog"
import { type ReactNode, useSyncExternalStore } from "react"
import { Button } from "./button.tsx"
import { cn } from "./cn.ts"

export function Dialog({
  open,
  onOpenChange,
  title,
  description,
  children,
  className,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  title?: ReactNode
  description?: ReactNode
  children: ReactNode
  className?: string
}) {
  return (
    <D.Root open={open} onOpenChange={onOpenChange}>
      <D.Portal>
        <D.Backdrop className="fixed inset-0 z-40 bg-black/40 backdrop-blur-[1px] transition-opacity duration-150 data-[ending-style]:opacity-0 data-[starting-style]:opacity-0" />
        <D.Popup
          className={cn(
            "fixed left-1/2 top-[12vh] z-50 w-[min(32rem,calc(100vw-2rem))] -translate-x-1/2 rounded-xl border bg-popover p-5 text-foreground shadow-2xl outline-none transition-all duration-150 data-[ending-style]:scale-[0.98] data-[ending-style]:opacity-0 data-[starting-style]:scale-[0.98] data-[starting-style]:opacity-0",
            className,
          )}
        >
          {title && <D.Title className="text-base font-semibold">{title}</D.Title>}
          {description && <D.Description className="mt-1 text-sm text-muted-foreground">{description}</D.Description>}
          <div className={title || description ? "mt-4" : ""}>{children}</div>
        </D.Popup>
      </D.Portal>
    </D.Root>
  )
}

interface Ask {
  title: string
  body?: string
  confirm: string
  danger?: boolean
  resolve: (ok: boolean) => void
}
let asking: Ask | null = null
const fns = new Set<() => void>()
const emit = () => {
  for (const f of fns) f()
}

/** asks before something that can't be undone; resolves true when confirmed. */
export function confirm(o: Omit<Ask, "resolve">): Promise<boolean> {
  return new Promise((resolve) => {
    asking?.resolve(false)
    asking = { ...o, resolve }
    emit()
  })
}

export function ConfirmHost() {
  const a = useSyncExternalStore(
    (f) => {
      fns.add(f)
      return () => fns.delete(f)
    },
    () => asking,
  )
  const close = (ok: boolean) => {
    a?.resolve(ok)
    asking = null
    emit()
  }
  return (
    <Dialog open={a != null} onOpenChange={(o) => !o && close(false)} title={a?.title} description={a?.body}>
      <div className="flex justify-end gap-2">
        <Button variant="ghost" onClick={() => close(false)}>
          Cancel
        </Button>
        <Button variant={a?.danger ? "danger" : "primary"} onClick={() => close(true)} autoFocus>
          {a?.confirm}
        </Button>
      </div>
    </Dialog>
  )
}
