/**
 * the terminal UI's screens: the start screen while the daemon is reached, the home tabs (home/),
 * and a project's dashboard (dashboard.tsx). when the daemon restarts, the screen that was open
 * comes back on the new one.
 */
import path from "node:path"
import { createCliRenderer, EmbeddedTerminalRenderable, type KeyEvent } from "@opentui/core"
import { render, useKeyboard, useTerminalDimensions } from "@opentui/solid"
import { batch, createEffect, createSignal, Match, onCleanup, onMount, Show, Switch, untrack } from "solid-js"
import { createStore } from "solid-js/store"
import {
  ArcoClient,
  atWork,
  compareVersions,
  isDaemonRunning,
  restartDaemon,
  onDaemonGone,
  reconnectDaemon,
  type DaemonGone,
  VERSION,
  type ProjectView,
  type SessionInfo,
  isInside,
  paths,
} from "@arco/core"
import { C, sessionCounts } from "./ui/theme.ts"
import { sessionsLine, Splash, type Step } from "./splash.tsx"
import { accountsLine } from "./ui/accounts.ts"
import { copyText, selectedText } from "./ui/clipboard.ts"
import { fontOfferDue, fontStatus } from "@arco/core/platform/font"
import { updateChecksOn, updateOfferDue } from "@arco/core/platform/update-check"
import { closeOffer, offer, openOffer, passHeldKeys, patchUpdate, update } from "./ui/offers.ts"
import { FontOffer } from "./offers/font.tsx"
import { UpdateOffer, watchUpdates } from "./offers/update.tsx"
import { Projects } from "./home/projects.tsx"
import { Settings } from "./home/settings.tsx"
import type { HomeTab } from "./home/tabs.tsx"
import { Activity } from "./home/activity.tsx"
import { loadIconStyle } from "./ui/icons.ts"
import { Accounts } from "./home/accounts.tsx"
import { Skills } from "./home/skills.tsx"
import { AgentTab } from "./home/agent.tsx"
import type { Renderer } from "./dashboard/shared.ts"
import { Dashboard } from "./dashboard.tsx"
import { Ambient } from "./ambient.tsx"

/** shown while the daemon restarts: the screen that was open comes back once the new one answers. */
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
 * the start screen while the daemon is reached and the sessions load; Enter leads to the projects,
 * and a project to its dashboard. Esc goes back a screen. when the daemon restarts, the screen
 * that was open comes back on the new one.
 */
function Root(props: {
  cwd: string
  renderer: Renderer
  quit: (error?: unknown) => void
  /** quits and runs arco again in this terminal (a newer arco was installed). */
  restart: () => void
  /** takes a new connection; false once quitting, when it is closed instead. */
  onClient: (c: ArcoClient) => boolean
  /** the daemon went for good: quit, saying so. */
  lost: (message: string) => void
  /** open on an arco agent's chat (arco agent): arco's own (project null), or a project's. */
  agent?: { project: string | null }
}) {
  const [steps, setSteps] = createStore<Step[]>([])
  const [client, setClient] = createSignal<ArcoClient | null>(null)
  /** ambient: what Esc opens on the home tabs (the start screen is only for starting). */
  const [screen, setScreen] = createSignal<"start" | "projects" | "dashboard" | "ambient">("start")
  const [tab, setTab] = createSignal<HomeTab>("projects")
  const [project, setProject] = createSignal<ProjectView | null>(null)
  /** the session the dashboard opens on (a sign-in started from the Accounts tab). */
  const [focus, setFocus] = createSignal<string | null>(null)
  /** what the dashboard had selected, to select again after a restart. */
  const [selected, setSelected] = createSignal<string | null>(null)
  /** the Agent tab opens writing (arco agent in a terminal). */
  const [agentTyping, setAgentTyping] = createSignal(false)

  /** the saved project a folder is in (the innermost), or the folder as a project of its own. */
  const projectFor = async (c: ArcoClient, dir: string): Promise<ProjectView> => {
    const list = ((await c.request("project.list").catch(() => [])) as ProjectView[]).filter((p) =>
      isInside(p.path, dir),
    )
    list.sort((a, b) => b.path.length - a.path.length)
    return (
      list[0] ?? {
        id: "",
        name: path.basename(dir),
        path: dir,
        createdAt: 0,
        openedAt: null,
        exists: true,
        repos: [],
      }
    )
  }
  /** a session's project, its dashboard open on it. */
  const openSession = async (id: string) => {
    const c = client()
    if (!c) return
    const s = (await c.request("session.get", { id }).catch(() => null)) as SessionInfo | null
    if (!s) return
    const p = await projectFor(c, s.repoPath ?? s.worktreePath)
    batch(() => {
      setProject(p)
      setSelected(s.id)
      setFocus(null)
      setScreen("dashboard")
    })
  }
  /** an arco agent's chat, writing to it: arco's own in the Agent tab, a project's in its dashboard. */
  const openAgent = async (c: ArcoClient, project: string | null) => {
    if (!project) {
      batch(() => {
        setAgentTyping(true)
        setTab("agent")
        setScreen("projects")
      })
      return
    }
    const p = await projectFor(c, project)
    const a = (await c.request("agent.start", { project: p.path }).catch(() => null)) as SessionInfo | null
    batch(() => {
      setProject(p)
      setSelected(a?.id ?? null)
      setFocus(a?.id ?? null)
      setScreen("dashboard")
    })
  }
  const [reconnecting, setReconnecting] = createSignal<string | null>(null)
  let failure: unknown = null

  const keep = (c: ArcoClient) => {
    if (!props.onClient(c)) return false
    onDaemonGone(c, (why) => void comeBack(why))
    return true
  }
  /** the daemon went away: after a restart, wait for the new one and carry on there. */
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

  /** a step of the start screen's boot: its line while it runs, then what it found. */
  const begin = (label: string) => {
    const i = steps.length
    setSteps(i, { label, state: "running", at: Date.now() })
    return i
  }
  const done = (i: number, label: string) => setSteps(i, { state: "done", label, at: Date.now() })

  // a newer arco: looked for now and every six hours (offers/update.tsx).
  const updates = watchUpdates()
  onCleanup(updates.stop)

  // the daemon runs an older arco than this dashboard (arco was updated) while agents are mid-turn: it restarts on
  // this one once none is, and they continue where they were.
  let behind: ReturnType<typeof setInterval> | null = null
  const restartWhenIdle = () => {
    behind = setInterval(async () => {
      const c = client()
      if (!c) return
      const list = await c.request("session.list", { external: false }).catch(() => null)
      if (!list || atWork(list).length) return
      if (behind) clearInterval(behind)
      behind = null
      await restartDaemon().then(
        () => patchUpdate({ daemonBehind: null }),
        () => {},
      )
    }, 15_000)
  }
  onCleanup(() => {
    if (behind) clearInterval(behind)
  })

  onMount(async () => {
    const running = await isDaemonRunning()
    let i = begin(running ? "connecting to the daemon" : "starting the daemon")
    let c: ArcoClient
    try {
      c = await ArcoClient.connect({ client: "tui" })
    } catch (e) {
      failure = e
      setSteps(i, {
        state: "failed",
        label: running ? "couldn't reach the daemon" : "couldn't start the daemon",
        detail: (e as Error).message,
      })
      return
    }
    const info = await c.request("daemon.info").catch(() => null)
    done(i, `daemon ${running ? "running" : "started"}${info ? ` · pid ${info.pid} · ${info.version}` : ""}`)
    // a daemon older than this dashboard (arco was updated): it restarts on this arco now if no agent is mid-turn,
    // else once none is. its agents continue where they were.
    if (info?.version && compareVersions(info.version, VERSION) < 0) {
      const busy = atWork(await c.request("session.list", { external: false }).catch(() => [])).length
      if (busy) {
        done(
          begin("the daemon is behind"),
          `the daemon runs ${info.version}: it restarts on ${VERSION} once ${busy === 1 ? "the agent mid-turn finishes" : `the ${busy} agents mid-turn finish`}`,
        )
        patchUpdate({ daemonBehind: info.version })
        restartWhenIdle()
      } else {
        i = begin(`restarting the daemon on ${VERSION} (it runs ${info.version})`)
        c.close()
        try {
          const r = await restartDaemon()
          c = await ArcoClient.connect({ client: "tui" })
          const n = r.continued.length
          done(i, `daemon restarted on ${r.version}${n ? ` · ${n} agent${n === 1 ? "" : "s"} continue` : ""}`)
        } catch (e) {
          failure = e
          setSteps(i, { state: "failed", label: "couldn't restart the daemon", detail: (e as Error).message })
          return
        }
      }
    }
    if (!keep(c)) return
    i = begin("loading sessions")
    try {
      const list: SessionInfo[] = await c.request("session.list")
      done(i, sessionsLine({ total: list.length, ...sessionCounts(list) }))
    } catch (e) {
      failure = e
      setSteps(i, { state: "failed", label: "couldn't load the sessions", detail: (e as Error).message })
      return
    }
    // what else there is: each line says what it found, and none of them holds the dashboard back by failing.
    const look = async (label: string, read: () => Promise<string>) => {
      const k = begin(label)
      done(k, await read().catch(() => `${label}: couldn't read`))
    }
    await look("reading accounts", async () => accountsLine(await c.request("account.list", {})))
    await look("finding agents", async () => {
      // asked of the daemon: finding them can block for a moment (Windows reads its PATH from the registry).
      const found = Object.entries(await c.request("agents.detect"))
        .filter(([k, v]) => v.installed && k !== "shell")
        .map(([k]) => k)
      return found.length ? `agents: ${found.join(" · ")}` : "no agents installed yet: arco doctor says how"
    })
    await look("opening projects", async () => {
      const n = (await c.request("project.list")).length
      return n ? `${n} project${n === 1 ? "" : "s"} saved` : "no projects saved yet"
    })
    await look("checking the font", async () => {
      const f = fontStatus()
      if (!f.installed) return `font: ${f.family} isn't installed (5 Settings: F shows it beside yours)`
      if (f.inUse) return `font: ${f.family}, in ${f.terminal}`
      return `font: ${f.family} installed${f.terminal ? ` (5 Settings: F makes it ${f.terminal}'s)` : ""}`
    })
    await look("looking for a newer arco", async () => {
      if (!updateChecksOn()) return `arco ${VERSION} · not looking for updates ([updates] check)`
      await Promise.race([updates.first, Bun.sleep(800)])
      const n = update().newer
      if (n?.newer) return `arco ${n.latest} is out (this is ${VERSION})`
      if (n?.latest) return `arco ${VERSION} is the newest`
      return `arco ${VERSION} · still asking the npm registry: the header says when one is out`
    })
    await look("waking the arco agent", async () => {
      const a: SessionInfo | null = await c.request("agent.get")
      return a
        ? `arco agent ${a.status === "waiting" ? "ready" : a.status} on ${a.agent}`
        : "arco agent standing by (6 opens its chat)"
    })
    setClient(c)
    if (props.agent) void openAgent(c, props.agent.project)
  })

  // copying: drag over any text (an agent's terminal too) and it's copied when you let go; Ctrl+C copies what's
  // selected too. with nothing selected, Ctrl+C asks again before it quits, so reaching for copy never closes arco.
  // in an agent's terminal, Ctrl+C with nothing selected is the agent's (it interrupts it).
  const dims = useTerminalDimensions()
  const [note, setNote] = createSignal<string | null>(null)
  let noteTimer: ReturnType<typeof setTimeout> | null = null
  const say = (text: string) => {
    setNote(text)
    if (noteTimer) clearTimeout(noteTimer)
    noteTimer = setTimeout(() => setNote(null), 2500)
  }
  const copy = async (text: string) => {
    const ok = await copyText(props.renderer, text)
    say(ok ? `copied ${text.length} character${text.length === 1 ? "" : "s"}` : "couldn't reach the clipboard")
  }
  const onSelection = (sel: { getSelectedText(): string } | null) => {
    const text = sel?.getSelectedText() ?? ""
    if (text.trim()) void copy(text)
  }
  props.renderer.on("selection", onSelection)
  onCleanup(() => props.renderer.off("selection", onSelection))
  // once per start, on reaching the tabs: a newer arco when one is out, else arco's font while it isn't installed.
  let offered = false
  createEffect(() => {
    if (screen() !== "projects" || !client() || offered) return
    offered = true
    untrack(() => {
      const n = update().newer
      if (n && updateOfferDue(n)) openOffer("update")
      else if (fontOfferDue()) openOffer("font")
    })
  })

  let lastCtrlC = 0
  useKeyboard((key: KeyEvent) => {
    // an offer over the tabs takes every key first.
    if (offer() && passHeldKeys(key)) {
      key.preventDefault()
      key.stopPropagation()
      return
    }
    if (!(key.ctrl && key.name === "c")) return
    const text = selectedText(props.renderer)
    if (text.trim()) {
      key.preventDefault()
      key.stopPropagation()
      void copy(text)
      props.renderer.clearSelection()
      return
    }
    if (props.renderer.currentFocusedRenderable instanceof EmbeddedTerminalRenderable) return
    // a second Ctrl+C soon after goes through: the screen quits.
    if (Date.now() - lastCtrlC < 1500) return
    lastCtrlC = Date.now()
    key.preventDefault()
    key.stopPropagation()
    say("Ctrl+C again to quit (q quits) · drag over text to copy it")
  })

  return (
    <box width="100%" height="100%">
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
        <Match when={screen() === "ambient" && client()}>
          <Ambient version={VERSION} onBack={() => setScreen("projects")} onQuit={() => props.quit()} />
        </Match>
        <Match when={screen() === "dashboard" && client() && project()}>
          <Dashboard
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
            onBack={() => setScreen("ambient")}
            onQuit={() => props.quit()}
          />
        </Match>
        <Match when={screen() === "projects" && client() && tab() === "accounts"}>
          <Accounts
            client={client()!}
            tab={tab()}
            onTab={setTab}
            onSignIn={(s) => {
              // sign-ins run in arco's own folder: a dashboard of that folder shows them.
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
            onBack={() => setScreen("ambient")}
            onQuit={() => props.quit()}
          />
        </Match>
        <Match when={screen() === "projects" && client() && tab() === "skills"}>
          <Skills
            client={client()!}
            cwd={props.cwd}
            tab={tab()}
            onTab={setTab}
            onBack={() => setScreen("ambient")}
            onQuit={() => props.quit()}
          />
        </Match>
        <Match when={screen() === "projects" && client() && tab() === "activity"}>
          <Activity
            client={client()!}
            tab={tab()}
            onTab={setTab}
            onBack={() => setScreen("ambient")}
            onQuit={() => props.quit()}
          />
        </Match>
        <Match when={screen() === "projects" && client() && tab() === "agent"}>
          <AgentTab
            client={client()!}
            renderer={props.renderer}
            tab={tab()}
            onTab={setTab}
            typing={agentTyping()}
            onOpenSession={(id) => void openSession(id)}
            onBack={() => setScreen("ambient")}
            onQuit={() => props.quit()}
          />
        </Match>
        <Match when={screen() === "projects" && client() && tab() === "settings"}>
          <Settings
            client={client()!}
            tab={tab()}
            onTab={setTab}
            onBack={() => setScreen("ambient")}
            onQuit={() => props.quit()}
          />
        </Match>
      </Switch>
      <Show when={screen() === "projects" && client() && offer() === "font"}>
        <FontOffer onClose={closeOffer} />
      </Show>
      <Show when={screen() === "projects" && client() && offer() === "update"}>
        <UpdateOffer onClose={closeOffer} onRestart={props.restart} />
      </Show>
      <Show when={note()}>
        <box
          position="absolute"
          left={Math.max(0, dims().width - note()!.length - 4)}
          top={Math.max(0, dims().height - 2)}
          height={1}
          backgroundColor={C.accent}
          paddingLeft={1}
          paddingRight={1}
        >
          <text fg={C.bg}>{note()}</text>
        </box>
      </Show>
    </box>
  )
}

/** runs the dashboard until it quits; `restart` when it should run again on a newer arco just installed. */
export async function startApp(opts: {
  cwd: string
  /** open on an arco agent's chat: arco's own (project null), or a project's. */
  agent?: { project: string | null }
}): Promise<{ restart?: boolean }> {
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
  let restarting = false
  const restart = () => {
    if (finished) return
    restarting = true
    quit()
  }
  let lostMessage: string | null = null
  const onClient = (c: ArcoClient) => {
    // quit while the daemon was still starting (or restarting): this client is no longer wanted.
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
  await render(
    () => (
      <Root
        cwd={opts.cwd}
        renderer={renderer}
        quit={quit}
        restart={restart}
        onClient={onClient}
        lost={lost}
        agent={opts.agent}
      />
    ),
    renderer,
  )
  const error = await quitP
  // the renderer restores the terminal asynchronously; anything written before that lands on the
  // alternate screen and vanishes with it.
  await renderer.closed.catch(() => {})
  // a daemon that couldn't be reached is reported like any other failed command.
  if (error) throw error
  if (restarting) return { restart: true }
  if (lostMessage) process.stderr.write(lostMessage + "\n")
  else if (client)
    process.stdout.write(
      "arco: agents keep running in the background. `arco` reopens the dashboard, `arco ls` lists them.\n",
    )
  return {}
}
