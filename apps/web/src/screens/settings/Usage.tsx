/** what the agents used on a host: plan limits per account (as each agent last reported them), and totals. */
import type { HostView } from "@arco/client"
import { RefreshCw } from "lucide-react"
import { useState } from "react"
import { AGENT_LABEL } from "../../components/thread/TargetPicker.tsx"
import { Button } from "../../ui/button.tsx"
import { cn } from "../../ui/cn.ts"
import { RelativeTime } from "../../ui/misc.tsx"
import { toastError } from "../../ui/toast.tsx"
import { Loading, Note, Row, Section, useAsk } from "./parts.tsx"

function Bar({ pct }: { pct: number }) {
  return (
    <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
      <div
        className={cn("h-full rounded-full", pct >= 90 ? "bg-destructive" : pct >= 70 ? "bg-warning" : "bg-primary")}
        style={{ width: `${Math.min(100, Math.max(2, pct))}%` }}
      />
    </div>
  )
}

const money = (n: number | null) => (n == null ? "unknown" : `$${n.toFixed(n < 10 ? 2 : 0)}`)
const compact = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 })
const tokens = (t: { input: number; output: number; cacheRead: number } | null) =>
  t ? `${compact.format(t.input + t.output + t.cacheRead)} tokens` : "tokens unknown"

export function Usage({ host }: { host: HostView }) {
  const accounts = useAsk(host, "account.list", {})
  const probes = useAsk(host, "account.probes", {})
  const summary = useAsk(host, "usage.summary", {})
  const [refreshing, setRefreshing] = useState(false)
  const refresh = () => {
    setRefreshing(true)
    host.conn
      .request("account.probes", { refresh: true })
      .then(() => probes.reload())
      .catch(toastError)
      .finally(() => setRefreshing(false))
  }
  const byId = new Map((accounts.data ?? []).map((a) => [a.id, a]))
  const rows = Object.entries((probes.data ?? {}) as Record<string, any>)
  return (
    <>
      <Section
        title="Plan limits"
        description="As each agent last reported them. Asking again starts the agents briefly."
        right={
          <Button onClick={refresh} disabled={refreshing}>
            <RefreshCw className={cn(refreshing && "animate-spin")} /> Ask again
          </Button>
        }
      >
        {!probes.data ? (
          <Loading error={probes.error} />
        ) : rows.length === 0 ? (
          <Note>No account here reports plan limits.</Note>
        ) : (
          rows.map(([id, p]) => {
            const a = byId.get(id)
            return (
              <div key={id} className="px-4 py-3">
                <div className="flex items-baseline gap-2 text-sm">
                  <span>{a?.label ?? id}</span>
                  <span className="text-xs text-muted-foreground">
                    {AGENT_LABEL[a?.provider ?? ""] ?? a?.provider} {p.plan ? `· ${p.plan}` : ""}
                  </span>
                  <span className="ml-auto text-xs text-muted-foreground">
                    <RelativeTime at={p.at} />
                  </span>
                </div>
                {p.error && <p className="mt-1 text-xs text-destructive">{p.error}</p>}
                <div className="mt-2 flex flex-col gap-2.5">
                  {(p.limits ?? []).map((l: any) => (
                    <div key={l.name}>
                      <div className="mb-1 flex justify-between text-xs">
                        <span>{l.name}</span>
                        <span className="text-muted-foreground">
                          {Math.round(l.usedPercent)}% used
                          {l.resetsAt
                            ? ` · resets ${new Date(l.resetsAt).toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" })}`
                            : ""}
                        </span>
                      </div>
                      <Bar pct={l.usedPercent} />
                    </div>
                  ))}
                  {!p.limits?.length && !p.error && (
                    <p className="text-xs text-muted-foreground">No limit windows reported.</p>
                  )}
                </div>
              </div>
            )
          })
        )}
      </Section>
      <Section title="Totals" description={summary.data?.scope}>
        {!summary.data ? (
          <Loading error={summary.error} />
        ) : (
          <>
            <Row
              title="All agents"
              detail={`${summary.data.total.sessions} sessions · ${tokens(summary.data.total.tokens as any)} · ${money(summary.data.total.costUSD)}${summary.data.total.withCost < summary.data.total.sessions ? " (at least)" : ""}`}
            />
            {summary.data.providers.map((r) => (
              <Row
                key={r.key}
                title={AGENT_LABEL[r.key] ?? r.key}
                detail={`${r.sessions} sessions · ${tokens(r.tokens as any)} · ${money(r.costUSD)} · ${r.costSource}`}
              />
            ))}
          </>
        )}
      </Section>
    </>
  )
}
