/** a full page beside the sidebar: a header with a title (and the menu button on phones), and a scrolling body. */
import { PanelLeft } from "lucide-react"
import type { ReactNode } from "react"
import { Button } from "../ui/button.tsx"

export function Page({
  title,
  right,
  onMenu,
  children,
}: {
  title: string
  right?: ReactNode
  onMenu?: () => void
  children: ReactNode
}) {
  return (
    <div className="flex h-full min-w-0 flex-1 flex-col">
      <header className="safe-top flex h-12 shrink-0 items-center gap-2 border-b px-3">
        {onMenu && (
          <Button variant="ghost" size="icon-sm" onClick={onMenu} className="md:hidden">
            <PanelLeft />
          </Button>
        )}
        <span className="text-sm font-medium">{title}</span>
        <span className="flex-1" />
        {right}
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-3xl px-4 py-8">{children}</div>
      </div>
    </div>
  )
}
