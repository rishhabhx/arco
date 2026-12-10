/**
 * pipeline runs on every host: each run's steps with their threads, stopping one, and starting another (a pipeline,
 * in a project, with a task).
 */
import type { HostView } from "@arco/client"
import { Check, CircleDashed, CircleX, Loader, Play, Square, Workflow } from "lucide-react"
import { useEffect, useState } from "react"
import { titleOf } from "../lib/session.ts"
import { navigate, threadPath } from "../router.ts"
import { useHosts, useObservable, useWorkspace } from "../state.ts"
import { Button } from "../ui/button.tsx"
import { Dialog } from "../ui/dialog.tsx"
import { Menu, MenuItem } from "../ui/menu.tsx"
import { Empty, RelativeTime, Spinner } from "../ui/misc.tsx"
import { toast, toastError } from "../ui/toast.tsx"
import { Page } from "./Page.tsx"

type Run = {
  id: string
  pipeline: string
  task: string
  cwd: string
  status: string
  steps: { id: string; status: string; sessions: string[]; note: string | null }[]
  createdAt: number
  updatedAt: number
}

/** a host's runs, asked again every few seconds while any is running. */
function useRuns(host: HostView) {
  const live = useObservable(host.conn.state).phase === "live"
  const [runs, setRuns] = useState<Run[] | null>(null)
  const [tick, setTick] = useState(0)
  // biome-ignore lint/correctness/useExhaustiveDependencies: tick asks again
  useEffect(() => {
    if (!live || !host.host.scopes.includes("read")) return
    let gone = false
    host.conn
      .request("run.list")
      .then((r) => !gone && setRuns(r as unknown as Run[]))
      .catch(() => !gone && setRuns([]))
    return () => {
      gone = true
    }
  }, [host, live, tick])
  const running = runs?.some((r) => r.status === "running")
  useEffect(() => {
    if (!running) return
    const t = setInterval(() => setTick((n) => n + 1), 4000)
    return () => clearInterval(t)
  }, [running])
  return { runs, reload: () => setTick((n) => n + 1) }
}

function StepIcon({ status }: { status: string }) {
  if (status === "running" || status === "waiting") return <Loader className="size-3.5 animate-spin text-info" />
  if (status === "done") return <Check className="size-3.5 text-success" />
  if (status === "failed") return <CircleX className="size-3.5 text-destructive" />
  return <CircleDashed className="size-3.5 text-muted-foreground" />
}

function HostRuns({ host, titles }: { host: HostView; titles: Map<string, string> }) {
  const { runs, reload } = useRuns(host)
  const hosts = useHosts()
  if (!runs) return <Spinner />
  if (runs.length === 0) return null
  return (
    <section className="mb-8">
      {hosts.length > 1 && <h2 className="mb-2 text-xs font-medium text-muted-foreground">{host.host.label}</h2>}
      <div className="flex flex-col gap-3">
        {[...runs]
          .sort((a, b) => b.createdAt - a.createdAt)
          .map((r) => (
            <div key={r.id} className="rounded-xl border bg-card">
              <div className="flex items-center gap-3 px-4 py-3">
                <Workflow className="size-4 shrink-0 text-muted-foreground" />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm">
                    <span className="font-medium">{r.pipeline}</span> · {r.task}
                  </div>
                  <div className="mt-0.5 text-xs text-muted-foreground">
                    {r.status} · {r.cwd.split(/[\\/]/).filter(Boolean).pop()} · <RelativeTime at={r.createdAt} />
                  </div>
                </div>
                {r.status === "running" && host.host.scopes.includes("operate") && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() =>
                      host.conn
                        .request("run.stop", { id: r.id })
                        .then(() => {
                          toast("Run stopped")
                          reload()
                        })
                        .catch(toastError)
                    }
                  >
                    <Square /> Stop
                  </Button>
                )}
              </div>
              <ol className="border-t px-4 py-2">
                {r.steps.map((s) => (
                  <li key={s.id} className="flex min-h-8 flex-wrap items-center gap-x-2 gap-y-1 py-1 text-[13px]">
                    <StepIcon status={s.status} />
                    <span className="font-medium">{s.id}</span>
                    <span className="text-xs text-muted-foreground">{s.note ?? s.status}</span>
                    {s.sessions.map((id) => (
                      <button
                        key={id}
                        type="button"
                        onClick={() => navigate(threadPath(host.host.hostId, id))}
                        className="max-w-56 truncate rounded-md border px-1.5 py-0.5 text-xs hover:bg-accent"
                      >
                        {titles.get(id) ?? id}
                      </button>
                    ))}
                  </li>
                ))}
              </ol>
            </div>
          ))}
      </div>
    </section>
  )
}

function StartRun({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { groups } = useWorkspace()
  const projects = groups.filter((g) => g.project && g.host.host.scopes.includes("operate"))
  const [at, setAt] = useState(0)
  const g = projects[at]
  const [pipelines, setPipelines] = useState<{ name: string; description: string | null; error: string | null }[]>([])
  const [pipeline, setPipeline] = useState("review")
  const [task, setTask] = useState("")
  useEffect(() => {
    if (!open || !g) return
    g.host.conn
      .request("pipeline.list", { cwd: g.path })
      .then((r) => setPipelines(r as any))
      .catch(() => setPipelines([]))
  }, [open, g])
  const cur = pipelines.find((p) => p.name === pipeline)
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !o && onClose()}
      title="Start a run"
      description="A pipeline runs its steps as threads: build, review, fix, merge."
    >
      {!g ? (
        <p className="text-sm text-muted-foreground">No project on a host this device can start work on.</p>
      ) : (
        <form
          className="flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault()
            if (!task.trim()) return
            g.host.conn
              .request("run.start", { pipeline, task: task.trim(), cwd: g.path })
              .then(() => {
                toast("Run started")
                setTask("")
                onClose()
              })
              .catch(toastError)
          }}
        >
          <div className="flex flex-wrap gap-2">
            <Menu
              trigger={
                <Button variant="outline" size="sm">
                  {g.name}
                </Button>
              }
            >
              {projects.map((p, i) => (
                <MenuItem key={`${p.host.host.hostId}:${p.path}`} onClick={() => setAt(i)}>
                  {p.name}
                  {projects.some((q) => q.host !== p.host) && (
                    <span className="ml-2 text-xs text-muted-foreground">{p.host.host.label}</span>
                  )}
                </MenuItem>
              ))}
            </Menu>
            <Menu
              trigger={
                <Button variant="outline" size="sm">
                  {pipeline}
                </Button>
              }
            >
              {pipelines.map((p) => (
                <MenuItem key={p.name} onClick={() => setPipeline(p.name)}>
                  <div>
                    <div>{p.name}</div>
                    {p.description && <div className="text-xs text-muted-foreground">{p.description}</div>}
                  </div>
                </MenuItem>
              ))}
            </Menu>
          </div>
          {cur?.description && <p className="text-xs text-muted-foreground">{cur.description}</p>}
          {cur?.error && <p className="text-xs text-destructive">{cur.error}</p>}
          <textarea
            value={task}
            onChange={(e) => setTask(e.target.value)}
            rows={4}
            placeholder="The task, as you'd give it to an agent"
            className="w-full resize-none rounded-[var(--radius-control)] border border-input bg-transparent px-3 py-2 text-sm outline-none focus:border-ring"
          />
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" disabled={!task.trim() || Boolean(cur?.error)}>
              <Play /> Start
            </Button>
          </div>
        </form>
      )}
    </Dialog>
  )
}

export function Runs({ onMenu }: { onMenu?: () => void }) {
  const { hosts, threads } = useWorkspace()
  const [starting, setStarting] = useState(false)
  const titles = new Map(threads.map((t) => [t.session.id, titleOf(t.session)]))
  return (
    <Page
      title="Runs"
      onMenu={onMenu}
      right={
        <Button onClick={() => setStarting(true)}>
          <Play /> Start a run
        </Button>
      }
    >
      {hosts.map((h) => (
        <HostRuns key={h.host.hostId} host={h} titles={titles} />
      ))}
      <Empty icon={<Workflow />} title="Pipelines">
        A run is a pipeline of threads: one agent builds, another reviews, the findings go back. Define your own in
        arco.toml.
      </Empty>
      <StartRun open={starting} onClose={() => setStarting(false)} />
    </Page>
  )
}
