/**
 * what arco puts into the agents on a host: Claude Code's hooks (how arco hears what an agent does), and arco as an
 * MCP server in each agent you use outside arco. each says where it's written, and can be put in or taken out.
 */
import type { HostView } from "@arco/client"
import { Cable, Webhook } from "lucide-react"
import { AGENT_LABEL } from "../../components/thread/TargetPicker.tsx"
import { Button } from "../../ui/button.tsx"
import { toast, toastError } from "../../ui/toast.tsx"
import { can, Loading, Note, Row, Section, useAsk } from "./parts.tsx"

const STATE: Record<string, string> = {
  installed: "Added",
  missing: "Not added",
  stale: "Points at another arco",
  invalid: "File arco can't read",
}

export function Integrations({ host }: { host: HostView }) {
  const hooks = useAsk(host, "hooks.status", {})
  const outside = useAsk(host, "outside.status", {})
  const admin = can(host, "admin")
  const run = (p: Promise<unknown>, msg: string, reload: () => void) =>
    p
      .then(() => {
        toast(msg)
        reload()
      })
      .catch(toastError)
  const hookRows = (hooks.data ?? []) as any[]
  const outsideRows = (outside.data ?? []) as any[]
  return (
    <>
      <Section
        title="Claude Code hooks"
        description="How arco hears what Claude Code does: its turns, prompts and questions. Your own hooks in the same file stay."
        right={
          admin && (
            <div className="flex gap-1.5">
              <Button onClick={() => run(host.conn.request("hooks.install", {}), "Hooks installed", hooks.reload)}>
                Install
              </Button>
              <Button
                variant="ghost"
                onClick={() => run(host.conn.request("hooks.uninstall", {}), "Hooks removed", hooks.reload)}
              >
                Remove
              </Button>
            </div>
          )
        }
      >
        {!hooks.data ? (
          <Loading error={hooks.error} />
        ) : hookRows.length === 0 ? (
          <Note>No Claude Code accounts on this host.</Note>
        ) : (
          hookRows.map((h) => (
            <Row
              key={h.account}
              icon={<Webhook />}
              title={h.account}
              detail={
                h.error ??
                `${h.installed.length ? `${h.installed.length} events` : "Not installed"}${h.stale.length ? ` · ${h.stale.length} point at another arco` : ""}${h.others ? ` · ${h.others} of your own` : ""} · ${h.file}`
              }
            />
          ))
        )}
      </Section>
      <Section
        title="arco in your other agents"
        description="arco as an MCP server in agents you run outside arco, so they can start and watch arco's threads."
        right={
          admin && (
            <div className="flex gap-1.5">
              <Button
                onClick={() => run(host.conn.request("outside.install", {}), "Added to your agents", outside.reload)}
              >
                Add
              </Button>
              <Button
                variant="ghost"
                onClick={() =>
                  run(host.conn.request("outside.uninstall", {}), "Removed from your agents", outside.reload)
                }
              >
                Remove
              </Button>
            </div>
          )
        }
      >
        {!outside.data ? (
          <Loading error={outside.error} />
        ) : (
          outsideRows.map((o) => (
            <Row
              key={`${o.agent}:${o.account}:${o.file}`}
              icon={<Cable />}
              title={
                o.account ? `${AGENT_LABEL[o.agent] ?? o.agent} · ${o.account}` : (AGENT_LABEL[o.agent] ?? o.agent)
              }
              detail={o.error ?? `${STATE[o.state] ?? o.state} · ${o.file}`}
            />
          ))
        )}
      </Section>
    </>
  )
}
