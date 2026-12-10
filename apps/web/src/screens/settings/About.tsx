/** about a host's arco: its version and daemon, and what arco's own check (doctor) finds. */
import type { HostView } from "@arco/client"
import { CircleAlert, CircleCheck, Info } from "lucide-react"
import { RelativeTime } from "../../ui/misc.tsx"
import { Loading, Row, Section, useAsk } from "./parts.tsx"

export function About({ host }: { host: HostView }) {
  const info = useAsk(host, "daemon.info")
  const doctor = useAsk(host, "doctor", {})
  const i = info.data as any
  const checks = (Array.isArray(doctor.data) ? doctor.data : ((doctor.data as any)?.checks ?? [])) as any[]
  return (
    <>
      <Section title="arco">
        {!i ? (
          <Loading error={info.error} />
        ) : (
          <>
            <Row
              icon={<Info />}
              title={`arco ${i.version}`}
              detail={
                <>
                  daemon started <RelativeTime at={i.startedAt} /> · {i.sessions} sessions, {i.live} running ·{" "}
                  {i.clients} clients · {i.pty}
                </>
              }
            />
            <Row title="Home" detail={<span className="font-mono">{i.home}</span>} />
          </>
        )}
      </Section>
      <Section title="Checks" description="What arco's own check finds on this host (arco doctor).">
        {!doctor.data ? (
          <Loading error={doctor.error} />
        ) : (
          checks.map((c) => (
            <Row
              key={c.id}
              icon={
                c.status === "fail" ? (
                  <CircleAlert className="text-destructive" />
                ) : c.status === "warn" ? (
                  <CircleAlert className="text-warning" />
                ) : c.status === "info" ? (
                  <Info />
                ) : (
                  <CircleCheck className="text-success" />
                )
              }
              title={c.label}
              detail={
                <>
                  {c.detail}
                  {c.fix && <span className="mt-0.5 block font-mono">{c.fix}</span>}
                </>
              }
            />
          ))
        )}
      </Section>
    </>
  )
}
