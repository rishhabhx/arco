/** what every settings page is made of: sections of rows, a host picker, and requests that say how they went. */
import type { HostView } from "@arco/client"
import type { Method, ParamsArg, Result } from "@arco/core/api"
import { MonitorSmartphone } from "lucide-react"
import { type ReactNode, useCallback, useEffect, useState } from "react"
import { useHosts, useObservable } from "../../state.ts"
import { cn } from "../../ui/cn.ts"
import { Menu, MenuItem } from "../../ui/menu.tsx"
import { Spinner } from "../../ui/misc.tsx"

export function Section({
  title,
  description,
  right,
  children,
}: {
  title: string
  description?: ReactNode
  right?: ReactNode
  children: ReactNode
}) {
  return (
    <section className="mb-8">
      <div className="mb-3 flex items-end gap-3">
        <div className="min-w-0 flex-1">
          <h2 className="text-sm font-medium">{title}</h2>
          {description && <p className="mt-0.5 text-xs text-muted-foreground">{description}</p>}
        </div>
        {right}
      </div>
      <div className="divide-y rounded-xl border bg-card">{children}</div>
    </section>
  )
}

export function Row({
  title,
  detail,
  icon,
  children,
  className,
}: {
  title: ReactNode
  detail?: ReactNode
  icon?: ReactNode
  children?: ReactNode
  className?: string
}) {
  return (
    <div className={cn("flex items-center gap-3 px-4 py-3", className)}>
      {icon && <div className="shrink-0 text-muted-foreground [&_svg]:size-4">{icon}</div>}
      <div className="min-w-0 flex-1">
        <div className="text-sm">{title}</div>
        {detail && <div className="mt-0.5 text-xs text-muted-foreground [overflow-wrap:anywhere]">{detail}</div>}
      </div>
      {children && <div className="flex shrink-0 items-center gap-1.5">{children}</div>}
    </div>
  )
}

export function Note({ children }: { children: ReactNode }) {
  return <p className="px-4 py-3 text-sm text-muted-foreground">{children}</p>
}

/** a request to the host, asked when the page opens and again on reload(); null data until it answers. */
const IDLE_STATE = { phase: "idle" }
const IDLE = { get: () => IDLE_STATE, subscribe: () => () => {} } as any

export function useAsk<M extends Method>(host: HostView | undefined, method: M, ...[params]: ParamsArg<M>) {
  const [data, setData] = useState<Result<M> | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const key = JSON.stringify(params ?? {})
  const live = (useObservable(host?.conn.state ?? IDLE) as { phase: string }).phase === "live"
  // biome-ignore lint/correctness/useExhaustiveDependencies: params are compared by value
  const reload = useCallback(() => {
    if (!host || !live) return
    setLoading(true)
    setError(null)
    ;(host.conn.request as any)(method, params ?? {})
      .then((r: Result<M>) => setData(r))
      .catch((e: Error) => setError(e.message))
      .finally(() => setLoading(false))
  }, [host, method, key, live])
  useEffect(reload, [reload])
  return { data, error, loading, reload }
}

export function Loading({ error }: { error?: string | null }) {
  return error ? (
    <Note>{error}</Note>
  ) : (
    <div className="flex justify-center p-6">
      <Spinner />
    </div>
  )
}

/** which host a per-host page is about, when this device has several. */
export function HostPicker({ host, onChange }: { host: HostView; onChange: (id: string) => void }) {
  const hosts = useHosts()
  const st = useObservable(host.conn.state)
  if (hosts.length < 2) return null
  return (
    <Menu
      align="end"
      trigger={
        <button
          type="button"
          className="inline-flex h-7 items-center gap-1.5 rounded-md border px-2 text-[13px] hover:bg-accent"
        >
          <MonitorSmartphone className="size-3.5" />
          {host.host.label}
          {st.phase !== "live" && <span className="text-xs text-muted-foreground">({st.phase})</span>}
        </button>
      }
    >
      {hosts.map((h) => (
        <MenuItem key={h.host.hostId} onClick={() => onChange(h.host.hostId)}>
          {h.host.label}
        </MenuItem>
      ))}
    </Menu>
  )
}

export const can = (host: HostView, scope: "read" | "operate" | "terminal" | "admin") =>
  host.host.scopes.includes(scope)

export function NeedsScope({ scope }: { scope: string }) {
  return <Note>This device can't change this: it needs the {scope} scope (pair it again with --scope full).</Note>
}
