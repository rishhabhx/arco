/** dropdown menus (Base UI): a trigger, then items, separators and labels in a popup. */
import { Menu as M } from "@base-ui/react/menu"
import type { ReactElement, ReactNode } from "react"
import { cn } from "./cn.ts"

export const popupClass =
  "z-50 min-w-44 overflow-hidden rounded-lg border bg-popover p-1 text-sm text-foreground shadow-lg outline-none data-[ending-style]:opacity-0 data-[starting-style]:opacity-0 transition-opacity duration-100"

export function Menu({
  trigger,
  children,
  align = "start",
  side = "bottom",
}: {
  trigger: ReactElement
  children: ReactNode
  align?: "start" | "center" | "end"
  side?: "top" | "bottom" | "left" | "right"
}) {
  return (
    <M.Root>
      <M.Trigger render={trigger} />
      <M.Portal>
        <M.Positioner align={align} side={side} sideOffset={4} className="z-50">
          <M.Popup className={popupClass}>{children}</M.Popup>
        </M.Positioner>
      </M.Portal>
    </M.Root>
  )
}

export function MenuItem({
  children,
  onClick,
  icon,
  danger,
  disabled,
  hint,
}: {
  children: ReactNode
  onClick?: () => void
  icon?: ReactNode
  danger?: boolean
  disabled?: boolean
  hint?: ReactNode
}) {
  return (
    <M.Item
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "flex h-8 cursor-default select-none items-center gap-2 rounded-md px-2 outline-none data-[highlighted]:bg-accent data-[disabled]:opacity-40 [&_svg]:size-4 [&_svg]:text-muted-foreground",
        danger && "text-destructive [&_svg]:text-destructive",
      )}
    >
      {icon}
      <span className="flex-1 truncate">{children}</span>
      {hint && <span className="text-xs text-muted-foreground">{hint}</span>}
    </M.Item>
  )
}

export function MenuSeparator() {
  return <M.Separator className="-mx-1 my-1 h-px bg-border" />
}

export function MenuLabel({ children }: { children: ReactNode }) {
  return (
    <M.Group>
      <M.GroupLabel className="px-2 pb-1 pt-1.5 text-xs font-medium text-muted-foreground">{children}</M.GroupLabel>
    </M.Group>
  )
}
