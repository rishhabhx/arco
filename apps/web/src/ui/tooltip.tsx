/** tooltips (Base UI): one provider so moving between triggers doesn't wait again. */
import { Tooltip as T } from "@base-ui/react/tooltip"
import type { ReactElement, ReactNode } from "react"

export function TooltipProvider({ children }: { children: ReactNode }) {
  return (
    <T.Provider delay={400} closeDelay={0}>
      {children}
    </T.Provider>
  )
}

export function Tip({
  content,
  children,
  side = "bottom",
}: {
  content: ReactNode
  children: ReactElement
  side?: "top" | "bottom" | "left" | "right"
}) {
  if (!content) return children
  return (
    <T.Root>
      <T.Trigger render={children} />
      <T.Portal>
        <T.Positioner side={side} sideOffset={6} className="z-[60]">
          <T.Popup className="rounded-md bg-foreground px-2 py-1 text-xs text-background shadow-md transition-opacity duration-100 data-[ending-style]:opacity-0 data-[starting-style]:opacity-0">
            {content}
          </T.Popup>
        </T.Positioner>
      </T.Portal>
    </T.Root>
  )
}
