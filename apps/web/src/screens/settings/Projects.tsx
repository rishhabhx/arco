/** a host's projects: adding, renaming and removing them, and each one's scripts and schedules. */
import type { HostView } from "@arco/client"
import type { ProjectInfo } from "@arco/core/types"
import { CalendarClock, ChevronRight, FolderGit2, Pencil, Play, Plus, Trash2 } from "lucide-react"
import { useState } from "react"
import { navigate, newPath, threadPath } from "../../router.ts"
import { useObservable } from "../../state.ts"
import { Button } from "../../ui/button.tsx"
import { cn } from "../../ui/cn.ts"
import { confirm } from "../../ui/dialog.tsx"
import { RelativeTime } from "../../ui/misc.tsx"
import { askText } from "../../ui/prompt.tsx"
import { toast, toastError } from "../../ui/toast.tsx"
import { can, Loading, Note, Row, Section, useAsk } from "./parts.tsx"

function ProjectExtras({ host, p }: { host: HostView; p: ProjectInfo }) {
  const scripts = useAsk(host, "script.list", { cwd: p.path })
  const schedules = useAsk(host, "schedule.list", { cwd: p.path })
  const entries = Object.entries((scripts.data?.scripts ?? {}) as Record<string, string>)
  const mine = (schedules.data ?? []).filter((s: any) =>
    s.repo.replace(/\\/g, "/").toLowerCase().startsWith(p.path.replace(/\\/g, "/").toLowerCase()),
  )
  return (
    <div className="border-t bg-muted/40 px-4 py-3 text-sm">
      <p className="mb-1.5 text-xs font-medium text-muted-foreground">Scripts (arco.toml)</p>
      {!scripts.data ? (
        <Loading error={scripts.error} />
      ) : entries.length === 0 ? (
        <p className="text-xs text-muted-foreground">None. Add them under [scripts] in arco.toml.</p>
      ) : (
        entries.map(([name, cmd]) => (
          <div key={name} className="flex h-8 items-center gap-2">
            <span className="font-medium">{name}</span>
            <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground">{cmd}</span>
            {can(host, "terminal") && (
              <Button
                variant="ghost"
                size="xs"
                onClick={() =>
                  host.conn
                    .request("script.run", { name, cwd: p.path })
                    .then((s: any) => navigate(threadPath(host.host.hostId, s.id)))
                    .catch(toastError)
                }
              >
                <Play /> Run
              </Button>
            )}
          </div>
        ))
      )}
      <p className="mb-1.5 mt-3 text-xs font-medium text-muted-foreground">Schedules</p>
      {!schedules.data ? (
        <Loading error={schedules.error} />
      ) : mine.length === 0 ? (
        <p className="text-xs text-muted-foreground">None. Add them under [[schedules]] in arco.toml.</p>
      ) : (
        mine.map((s: any) => (
          <div key={s.name} className="flex min-h-8 items-center gap-2">
            <CalendarClock className="size-3.5 text-muted-foreground" />
            <span className="font-medium">{s.name}</span>
            <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
              every {s.every} · {s.runs}
              {s.next ? (
                <>
                  {" "}
                  · next{" "}
                  {new Date(s.next).toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" })}
                </>
              ) : null}
              {s.error ? ` · ${s.error}` : ""}
            </span>
            {can(host, "operate") && (
              <Button
                variant="ghost"
                size="xs"
                onClick={() =>
                  host.conn
                    .request("schedule.run", { name: s.name, cwd: p.path })
                    .then(() => toast(`${s.name} started`))
                    .catch(toastError)
                }
              >
                <Play /> Run now
              </Button>
            )}
          </div>
        ))
      )}
    </div>
  )
}

export function Projects({ host }: { host: HostView }) {
  const { projects, synced } = useObservable(host.projects)
  const [open, setOpen] = useState<string | null>(null)
  const operate = can(host, "operate")
  const done = (msg: string) => () => {
    toast(msg)
    host.reloadProjects()
  }
  return (
    <Section
      title="Projects"
      description="Folders on this host you work in: a repository, or a folder of several."
      right={
        operate && (
          <Button
            onClick={async () => {
              const path = await askText({
                title: "Add a project",
                value: "",
                placeholder: "Its folder on the host, e.g. ~/code/app",
                confirm: "Add",
              })
              if (path?.trim())
                host.conn.request("project.add", { path: path.trim() }).then(done("Project added")).catch(toastError)
            }}
          >
            <Plus /> Add project
          </Button>
        )
      }
    >
      {!synced ? (
        <Loading />
      ) : projects.length === 0 ? (
        <Note>No projects yet.</Note>
      ) : (
        projects.map((p) => (
          <div key={p.id}>
            <Row
              icon={<FolderGit2 />}
              title={
                <button
                  type="button"
                  onClick={() => setOpen(open === p.id ? null : p.id)}
                  className="flex items-center gap-1.5"
                >
                  <ChevronRight className={cn("size-3.5 transition-transform", open === p.id && "rotate-90")} />
                  {p.name}
                </button>
              }
              detail={
                <>
                  <span className="font-mono">{p.path}</span>
                  {p.openedAt ? (
                    <>
                      {" "}
                      · opened <RelativeTime at={p.openedAt} />
                    </>
                  ) : null}
                </>
              }
            >
              <Button variant="ghost" size="sm" onClick={() => navigate(newPath(host.host.hostId, p.path))}>
                New thread
              </Button>
              {operate && (
                <>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    onClick={async () => {
                      const name = await askText({ title: "Rename project", value: p.name, confirm: "Rename" })
                      if (name?.trim())
                        host.conn
                          .request("project.rename", { id: p.id, name: name.trim() })
                          .then(done("Renamed"))
                          .catch(toastError)
                    }}
                  >
                    <Pencil />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    onClick={async () => {
                      if (
                        await confirm({
                          title: `Remove ${p.name}?`,
                          body: "Only from arco's list: the folder and its threads stay.",
                          confirm: "Remove",
                          danger: true,
                        })
                      )
                        host.conn
                          .request("project.remove", { id: p.id })
                          .then(done("Project removed"))
                          .catch(toastError)
                    }}
                  >
                    <Trash2 />
                  </Button>
                </>
              )}
            </Row>
            {open === p.id && <ProjectExtras host={host} p={p} />}
          </div>
        ))
      )}
    </Section>
  )
}
