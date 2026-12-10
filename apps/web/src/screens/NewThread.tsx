/**
 * a new thread: which host and project, which agent and model, in its own worktree or in the folder itself; then
 * the first message. the draft is kept until it's sent.
 */
import type { HostView } from "@arco/client"
import type { ChatTarget } from "@arco/core/chat/types"
import { ChevronDown, FolderGit2, GitBranch, MonitorSmartphone, PanelLeft } from "lucide-react"
import { useEffect, useMemo } from "react"
import { useLocal } from "../lib/local.ts"
import { navigate, threadPath } from "../router.ts"
import { useObservable, useWorkspace } from "../state.ts"
import { Button } from "../ui/button.tsx"
import { cn } from "../ui/cn.ts"
import { Menu, MenuItem, MenuLabel, MenuSeparator } from "../ui/menu.tsx"
import { Composer } from "../components/thread/Composer.tsx"
import { AGENT_LABEL, TargetPicker, useChoices } from "../components/thread/TargetPicker.tsx"
import { Logo } from "../components/sidebar/Sidebar.tsx"
import { RecentThreads } from "../components/thread/RecentThreads.tsx"
import { needOf } from "../lib/session.ts"

// agents arco drives behind its own chat; the rest run in their terminal.
const CHAT_AGENTS = new Set(["claude", "codex"])

export function NewThread({
  hostId,
  project,
  onMenu,
}: {
  hostId: string | null
  project: string | null
  onMenu?: () => void
}) {
  const { hosts, groups, threads } = useWorkspace()
  const waiting = threads.filter((t) => needOf(t.session) === "you").length
  const [lastHost, setLastHost] = useLocal<string | null>("new.host", null)
  const [lastProject, setLastProject] = useLocal<string | null>("new.project", null)
  const [worktree, setWorktree] = useLocal<boolean>("new.worktree", true)
  const host: HostView | undefined = hosts.find((h) => h.host.hostId === (hostId ?? lastHost)) ?? hosts[0]
  const projects = useObservable(host?.projects ?? hosts[0]!.projects).projects
  const projectPath =
    project ??
    (lastProject && projects.some((p) => p.path === lastProject) ? lastProject : null) ??
    projects[0]?.path ??
    null
  const choices = useChoices(host!.conn)
  const [target, setTarget] = useLocal<ChatTarget>(`new.target.${host?.host.hostId}`, {
    agent: "claude",
    accountId: null,
    model: null,
    effort: null,
  })
  useEffect(() => {
    // the default agent once the host says which it has.
    if (!choices) return
    const have = choices.models.map((m) => m.agent)
    if (have.length && !have.includes(target.agent))
      setTarget({ agent: have[0] as ChatTarget["agent"], accountId: null, model: null, effort: null })
  }, [choices, target.agent, setTarget])
  const live = useObservable(host!.conn.state).phase === "live"
  const otherFolders = useMemo(
    () => groups.filter((g) => g.host === host && !g.project).map((g) => g.path),
    [groups, host],
  )
  const projectName =
    projects.find((p) => p.path === projectPath)?.name ?? projectPath?.split(/[\\/]/).pop() ?? "Choose a project"

  const start = async (text: string) => {
    if (!host || !projectPath) throw new Error("Choose a project first.")
    const chat = CHAT_AGENTS.has(target.agent)
    const s = await host.conn.request("session.create", {
      cwd: projectPath,
      agent: target.agent,
      accountId: target.accountId ?? undefined,
      model: target.model ?? undefined,
      effort: target.effort ?? undefined,
      prompt: text,
      worktree,
      transport: chat ? "chat" : undefined,
    })
    setLastHost(host.host.hostId)
    setLastProject(projectPath)
    navigate(threadPath(host.host.hostId, s.id), true)
  }

  if (!host) return null
  return (
    <div className="flex h-full min-w-0 flex-1 flex-col">
      <div className="safe-top flex h-12 shrink-0 items-center gap-2 border-b px-3 md:hidden">
        {onMenu && (
          <Button variant="outline" size="sm" onClick={onMenu}>
            <PanelLeft /> Threads
            {waiting > 0 && (
              <span className="ml-0.5 rounded-full bg-warning px-1.5 text-[11px] font-medium text-black">
                {waiting}
              </span>
            )}
          </Button>
        )}
        <span className="ml-auto flex items-center gap-1.5 text-sm font-medium">
          <Logo className="size-5" /> arco
        </span>
      </div>
      <div className="flex flex-1 flex-col items-center justify-start overflow-y-auto px-4 pt-8 pb-6 md:justify-center md:pt-0 md:pb-[12vh]">
        <Logo className="mb-5 hidden size-9 opacity-90 md:block" />
        <h1 className="mb-1 text-center text-2xl font-semibold tracking-tight">What should we build?</h1>
        <div className="mb-6 flex flex-wrap items-center justify-center gap-1 text-sm text-muted-foreground">
          {hosts.length > 1 && (
            <Menu
              trigger={
                <button
                  type="button"
                  className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 hover:bg-accent hover:text-foreground"
                >
                  <MonitorSmartphone className="size-4" />
                  {host.host.label}
                  <ChevronDown className="size-3.5" />
                </button>
              }
            >
              <MenuLabel>Host</MenuLabel>
              {hosts.map((h) => (
                <MenuItem key={h.host.hostId} onClick={() => setLastHost(h.host.hostId)}>
                  {h.host.label}
                </MenuItem>
              ))}
            </Menu>
          )}
          <span>in</span>
          <Menu
            trigger={
              <button
                type="button"
                className="inline-flex h-7 max-w-64 items-center gap-1.5 rounded-md px-2 font-medium text-foreground hover:bg-accent"
              >
                <FolderGit2 className="size-4 shrink-0" />
                <span className="truncate">{projectName}</span>
                <ChevronDown className="size-3.5 shrink-0" />
              </button>
            }
          >
            <MenuLabel>Projects</MenuLabel>
            {projects.map((p) => (
              <MenuItem
                key={p.id}
                onClick={() => setLastProject(p.path)}
                hint={p.path === projectPath ? "✓" : undefined}
              >
                {p.name}
              </MenuItem>
            ))}
            {otherFolders.length > 0 && (
              <>
                <MenuSeparator />
                <MenuLabel>Other folders</MenuLabel>
                {otherFolders.map((f) => (
                  <MenuItem key={f} onClick={() => setLastProject(f)}>
                    {f.split("/").pop()}
                  </MenuItem>
                ))}
              </>
            )}
            {projects.length === 0 && otherFolders.length === 0 && (
              <MenuItem disabled>No projects. Add one on the host: arco projects add</MenuItem>
            )}
          </Menu>
        </div>
        <div className="w-full max-w-3xl">
          <Composer
            hero
            draftKey={`new.${host.host.hostId}`}
            disabled={!live || !projectPath}
            placeholder={!live ? "Not connected to this host" : `Ask ${AGENT_LABEL[target.agent] ?? target.agent} to…`}
            onSend={(text) => start(text)}
            autoFocus
            controls={
              <>
                <TargetPicker conn={host.conn} target={target} onChange={setTarget} disabled={!live} />
                <button
                  type="button"
                  onClick={() => setWorktree(!worktree)}
                  className={cn(
                    "inline-flex h-7 items-center gap-1 rounded-md px-2 text-[13px] hover:bg-accent",
                    worktree ? "text-foreground" : "text-muted-foreground",
                  )}
                  title={worktree ? "Its own worktree and branch" : "In the project folder itself"}
                >
                  <GitBranch className="size-3.5" />
                  {worktree ? "New worktree" : "Local"}
                </button>
              </>
            }
          />
        </div>
        {/* on a phone the sidebar is folded away: the latest threads are here instead. */}
        <RecentThreads threads={threads} className="mt-8 max-w-3xl md:hidden" />
      </div>
    </div>
  )
}
