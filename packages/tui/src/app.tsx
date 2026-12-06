/**
 * The arco dashboard for a project, in cards like the other screens.
 *
 * Header: the project and its views (1 terminal, 2 diff, 3 activity), what its agents are doing.
 * Left: a card of every session (status, agent@account, changes, views), and one of the files
 * agents share when they do. Right: the selected session in a card whose top edge says which it
 * is: its live terminal (an embedded terminal emulator attached to the daemon's PTY), its diff, or
 * its details, usage, plan limits and events.
 *
 * Sessions live in the daemon, so quitting the dashboard never stops an agent.
 */
import { createCliRenderer, type KeyEvent } from "@opentui/core"
import { render, useKeyboard, useTerminalDimensions } from "@opentui/solid"
import { batch, createSignal, Match, onMount, Show, Switch } from "solid-js"
import { createStore } from "solid-js/store"
import {
  ArcoClient,
  isDaemonRunning,
  onDaemonGone,
  reconnectDaemon,
  type DaemonGone,
  VERSION,
  type ProjectView,
  type SessionInfo,
  paths,
} from "@arco/core"
import { C, sessionCounts } from "./ui/theme.ts"
import { sessionsLine, Splash, type Step } from "./splash.tsx"
import { Projects } from "./home/projects.tsx"
import { Settings } from "./home/settings.tsx"
import type { HomeTab } from "./home/tabs.tsx"
import { Activity } from "./home/activity.tsx"
import { loadIconStyle } from "./ui/icons.ts"
import { Accounts } from "./home/accounts.tsx"
import { Skills } from "./home/skills.tsx"
import type { Renderer } from "./dashboard/shared.ts"
import { createDashboard, type AppProps } from "./dashboard/state.tsx"
import { handleKey } from "./dashboard/keys.tsx"
import { DashboardView } from "./dashboard/view.tsx"

function App(props: AppProps) {
  const d = createDashboard(props)
  useKeyboard((key) => handleKey(d, key))
  return <DashboardView d={d} />
}

/** Shown while the daemon restarts: the screen that was open comes back once the new one answers. */
function Reconnecting(props: { text: string; onQuit: () => void }) {
  const dims = useTerminalDimensions()
  useKeyboard((key: KeyEvent) => {
    if (key.name === "q" || (key.ctrl && key.name === "c")) props.onQuit()
  })
  return (
    <box width={dims().width} height={dims().height} alignItems="center" justifyContent="center" flexDirection="column">
      <text fg={C.dim}>{props.text}…</text>
      <text fg={C.faint}>q quits; agents keep running</text>
    </box>
  )
}

/**
 * The start screen while the daemon is reached and the sessions load; Enter leads to the projects,
 * and a project to its dashboard. Esc goes back a screen. When the daemon restarts, the screen
 * that was open comes back on the new one.
 */
function Root(props: {
  cwd: string
  renderer: Renderer
  quit: (error?: unknown) => void
  /** Takes a new connection; false once quitting, when it is closed instead. */
  onClient: (c: ArcoClient) => boolean
  /** The daemon went for good: quit, saying so. */
  lost: (message: string) => void
}) {
  const [steps, setSteps] = createStore<Step[]>([])
  const [client, setClient] = createSignal<ArcoClient | null>(null)
  const [screen, setScreen] = createSignal<"start" | "projects" | "dashboard">("start")
  const [tab, setTab] = createSignal<HomeTab>("projects")
  const [project, setProject] = createSignal<ProjectView | null>(null)
  /** The session the dashboard opens on (a sign-in started from the Accounts tab). */
  const [focus, setFocus] = createSignal<string | null>(null)
  /** What the dashboard had selected, to select again after a restart. */
  const [selected, setSelected] = createSignal<string | null>(null)
  const [reconnecting, setReconnecting] = createSignal<string | null>(null)
  let failure: unknown = null

  const keep = (c: ArcoClient) => {
    if (!props.onClient(c)) return false
    onDaemonGone(c, (why) => void comeBack(why))
    return true
  }
  /** The daemon went away: after a restart, wait for the new one and carry on there. */
  const comeBack = async (why: DaemonGone) => {
    if (why === "stopped")
      return props.lost("The arco daemon was stopped. Its agents continue when it starts again: arco")
    batch(() => {
      setReconnecting(why === "restart" ? "the arco daemon is restarting" : "lost the arco daemon; waiting for it")
      setClient(null)
    })
    const c = await reconnectDaemon("tui", why === "restart" ? 30_000 : 10_000)
    if (!c) {
      return props.lost(
        why === "restart"
          ? "The arco daemon didn't come back after restarting."
          : "Lost connection to the arco daemon. `arco` starts it again, and its agents continue.",
      )
    }
    if (!keep(c)) return
    batch(() => {
      setClient(c)
      setReconnecting(null)
    })
  }

  onMount(async () => {
    const running = await isDaemonRunning()
    setSteps([{ label: running ? "connecting to the daemon" : "starting the daemon", state: "running" }])
    let c: ArcoClient
    try {
      c = await ArcoClient.connect({ client: "tui" })
    } catch (e) {
      failure = e
      setSteps(0, {
        state: "failed",
        label: running ? "couldn't reach the daemon" : "couldn't start the daemon",
        detail: (e as Error).message,
      })
      return
    }
    if (!keep(c)) return
    setSteps(0, { state: "done", label: running ? "daemon running" : "daemon started" })
    setSteps(1, { label: "loading sessions", state: "running" })
    try {
      const list: SessionInfo[] = await c.request("session.list")
      setSteps(1, { state: "done", label: sessionsLine({ total: list.length, ...sessionCounts(list) }) })
    } catch (e) {
      failure = e
      setSteps(1, { state: "failed", label: "couldn't load the sessions", detail: (e as Error).message })
      return
    }
    setClient(c)
  })

  return (
    <Switch
      fallback={
        <Show
          when={reconnecting()}
          fallback={
            <Splash
              version={VERSION}
              steps={steps}
              ready={client() !== null}
              onStart={() => setScreen("projects")}
              onQuit={() => props.quit(failure)}
            />
          }
        >
          <Reconnecting text={reconnecting()!} onQuit={() => props.quit()} />
        </Show>
      }
    >
      <Match when={screen() === "dashboard" && client() && project()}>
        <App
          client={client()!}
          project={project()!}
          focus={focus()}
          select={selected()}
          onSelect={setSelected}
          back={() => {
            setFocus(null)
            setScreen("projects")
          }}
          quit={() => props.quit()}
          renderer={props.renderer}
        />
      </Match>
      <Match when={screen() === "projects" && client() && tab() === "projects"}>
        <Projects
          client={client()!}
          cwd={props.cwd}
          lastId={project()?.id ?? null}
          onOpen={(p) => {
            setProject(p)
            setScreen("dashboard")
          }}
          onTab={setTab}
          onBack={() => setScreen("start")}
          onQuit={() => props.quit()}
        />
      </Match>
      <Match when={screen() === "projects" && client() && tab() === "accounts"}>
        <Accounts
          client={client()!}
          tab={tab()}
          onTab={setTab}
          onSignIn={(s) => {
            // Sign-ins run in arco's own folder: a dashboard of that folder shows them.
            setProject({
              id: "",
              name: "sign in",
              path: paths.home,
              createdAt: 0,
              openedAt: null,
              exists: true,
              repos: [],
            })
            setFocus(s.id)
            setScreen("dashboard")
          }}
          onBack={() => setScreen("start")}
          onQuit={() => props.quit()}
        />
      </Match>
      <Match when={screen() === "projects" && client() && tab() === "skills"}>
        <Skills
          client={client()!}
          cwd={props.cwd}
          tab={tab()}
          onTab={setTab}
          onBack={() => setScreen("start")}
          onQuit={() => props.quit()}
        />
      </Match>
      <Match when={screen() === "projects" && client() && tab() === "activity"}>
        <Activity
          client={client()!}
          tab={tab()}
          onTab={setTab}
          onBack={() => setScreen("start")}
          onQuit={() => props.quit()}
        />
      </Match>
      <Match when={screen() === "projects" && client() && tab() === "settings"}>
        <Settings
          client={client()!}
          tab={tab()}
          onTab={setTab}
          onBack={() => setScreen("start")}
          onQuit={() => props.quit()}
        />
      </Match>
    </Switch>
  )
}

export async function startApp(opts: { cwd: string }): Promise<void> {
  loadIconStyle()
  const renderer = await createCliRenderer({ exitOnCtrlC: false, targetFps: 30 })
  let client: ArcoClient | null = null
  let finished = false
  let resolveQuit!: (error: unknown) => void
  const quitP = new Promise<unknown>((r) => (resolveQuit = r))
  const quit = (error: unknown = null) => {
    if (finished) return
    finished = true
    renderer.destroy()
    client?.close()
    resolveQuit(error)
  }
  let lostMessage: string | null = null
  const onClient = (c: ArcoClient) => {
    // Quit while the daemon was still starting (or restarting): this client is no longer wanted.
    if (finished) {
      c.close()
      return false
    }
    client = c
    return true
  }
  const lost = (message: string) => {
    if (finished) return
    finished = true
    lostMessage = message
    renderer.destroy()
    resolveQuit(null)
  }
  await render(() => <Root cwd={opts.cwd} renderer={renderer} quit={quit} onClient={onClient} lost={lost} />, renderer)
  const error = await quitP
  // The renderer restores the terminal asynchronously; anything written before that lands on the
  // alternate screen and vanishes with it.
  await renderer.closed.catch(() => {})
  // A daemon that couldn't be reached is reported like any other failed command.
  if (error) throw error
  if (lostMessage) process.stderr.write(lostMessage + "\n")
  else if (client)
    process.stdout.write(
      "arco: agents keep running in the background. `arco` reopens the dashboard, `arco ls` lists them.\n",
    )
}
