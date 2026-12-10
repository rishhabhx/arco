/** a host's skills (machine-wide, in ~/.agents/skills) and each agent's plugins. */
import type { HostView } from "@arco/client"
import { Puzzle, Sparkles, Trash2 } from "lucide-react"
import { AGENT_LABEL } from "../../components/thread/TargetPicker.tsx"
import { Button } from "../../ui/button.tsx"
import { confirm } from "../../ui/dialog.tsx"
import { toast, toastError } from "../../ui/toast.tsx"
import { can, Loading, Note, Row, Section, useAsk } from "./parts.tsx"

export function Skills({ host }: { host: HostView }) {
  const skills = useAsk(host, "skills.list", {})
  const plugins = useAsk(host, "plugins.list", {})
  const admin = can(host, "admin")
  const global = (skills.data as any)?.global as any[] | undefined
  const agents = ((plugins.data as any)?.agents ?? []) as any[]
  return (
    <>
      <Section
        title="Skills"
        description="Every agent on this host reads these (~/.agents/skills). Add more with arco skills add on the host."
      >
        {!global ? (
          <Loading error={skills.error} />
        ) : global.length === 0 ? (
          <Note>No skills yet.</Note>
        ) : (
          global.map((s) => (
            <Row
              key={s.name}
              icon={<Sparkles />}
              title={
                <span className="flex items-center gap-2">
                  {s.name}
                  {s.state !== "tracked" && (
                    <span className="rounded bg-muted px-1.5 text-[10px] text-muted-foreground">{s.state}</span>
                  )}
                </span>
              }
              detail={s.description ?? s.source ?? undefined}
            >
              {admin && (
                <Button
                  variant="ghost"
                  size="icon-sm"
                  onClick={async () => {
                    if (
                      await confirm({
                        title: `Remove the ${s.name} skill?`,
                        body: "From every agent on this host.",
                        confirm: "Remove",
                        danger: true,
                      })
                    )
                      host.conn
                        .request("skills.remove", { names: [s.name], global: true })
                        .then(() => {
                          toast("Skill removed")
                          skills.reload()
                        })
                        .catch(toastError)
                  }}
                >
                  <Trash2 />
                </Button>
              )}
            </Row>
          ))
        )}
      </Section>
      <Section title="Plugins" description="Each agent's own plugins, per account.">
        {!plugins.data ? (
          <Loading error={plugins.error} />
        ) : (
          agents.map((a) => (
            <div key={a.agent}>
              <Row
                icon={<Puzzle />}
                title={AGENT_LABEL[a.agent] ?? a.agent}
                detail={!a.installed ? "Not installed on this host" : undefined}
              />
              {a.homes?.flatMap((h: any) =>
                (h.plugins ?? []).map((p: any) => (
                  <Row
                    key={`${a.agent}:${h.account}:${p.id}`}
                    className="pl-11"
                    title={p.id}
                    detail={`${h.account}${p.enabled === false ? " · disabled" : ""}${p.scope ? ` · ${p.scope}` : ""}`}
                  >
                    {admin && (
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        onClick={async () => {
                          if (
                            await confirm({
                              title: `Remove ${p.id}?`,
                              body: `From ${AGENT_LABEL[a.agent] ?? a.agent}.`,
                              confirm: "Remove",
                              danger: true,
                            })
                          )
                            host.conn
                              .request("plugins.remove", { name: p.id, agents: [a.agent] })
                              .then(() => {
                                toast("Plugin removed")
                                plugins.reload()
                              })
                              .catch(toastError)
                        }}
                      >
                        <Trash2 />
                      </Button>
                    )}
                  </Row>
                )),
              )}
            </div>
          ))
        )}
      </Section>
    </>
  )
}
