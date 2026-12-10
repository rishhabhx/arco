/** the app's shell: sidebar beside the current page (a drawer on a phone), and the hosts that hold every dialog. */
import { useCallback, useEffect, useState } from "react"
import { CommandPalette } from "./components/palette/CommandPalette.tsx"
import { Sidebar } from "./components/sidebar/Sidebar.tsx"
import { ThreadView } from "./components/thread/ThreadView.tsx"
import { startNotifications } from "./lib/notify.ts"
import { navigate, useRoute } from "./router.ts"
import { AddHost, PairFromLink } from "./screens/Pair.tsx"
import { NewThread } from "./screens/NewThread.tsx"
import { Activity } from "./screens/Activity.tsx"
import { Issues } from "./screens/Issues.tsx"
import { Pulls } from "./screens/Pulls.tsx"
import { Runs } from "./screens/Runs.tsx"
import { Settings } from "./screens/settings/Settings.tsx"
import { ready, useHosts, useThread } from "./state.ts"
import { cn } from "./ui/cn.ts"
import { ConfirmHost } from "./ui/dialog.tsx"
import { Empty, Spinner } from "./ui/misc.tsx"
import { PromptHost } from "./ui/prompt.tsx"
import { Toaster } from "./ui/toast.tsx"
import { TooltipProvider } from "./ui/tooltip.tsx"
import { Button } from "./ui/button.tsx"

/** a pairing link this page was opened with (#pair=…&host=…), taken once. */
const pairLink = location.hash.includes("pair=") ? location.href : null

function Thread({ hostId, sessionId, onMenu }: { hostId: string; sessionId: string; onMenu: () => void }) {
  const { host, session, synced } = useThread(hostId, sessionId)
  if (!host)
    return (
      <div className="flex flex-1">
        <Empty title="This device isn't paired with that host">
          <Button className="mt-3" onClick={() => navigate("/", true)}>
            Go home
          </Button>
        </Empty>
      </div>
    )
  if (!session)
    return (
      <div className="flex flex-1 items-center justify-center">
        {synced ? <Empty title="That thread is gone" /> : <Spinner />}
      </div>
    )
  return <ThreadView key={`${hostId}/${sessionId}`} host={host} s={session} onMenu={onMenu} />
}

export function App() {
  const [loaded, setLoaded] = useState(false)
  const [pairing, setPairing] = useState(pairLink)
  const [drawer, setDrawer] = useState(false)
  const route = useRoute()
  const hosts = useHosts()
  useEffect(() => {
    ready.finally(() => {
      setLoaded(true)
      startNotifications()
    })
  }, [])
  // biome-ignore lint/correctness/useExhaustiveDependencies: the drawer closes when the page changes
  useEffect(() => setDrawer(false), [route])
  const done = useCallback(() => setPairing(null), [])
  const openMenu = useCallback(() => setDrawer(true), [])

  if (!loaded) return null
  if (pairing) return <PairFromLink link={pairing} done={done} />
  if (hosts.length === 0 && route.name !== "settings")
    return (
      <TooltipProvider>
        <AddHost first />
        <Toaster />
      </TooltipProvider>
    )

  let page: React.ReactNode
  switch (route.name) {
    case "thread":
      page = <Thread hostId={route.hostId} sessionId={route.sessionId} onMenu={openMenu} />
      break
    case "add":
      page = <AddHost onMenu={openMenu} />
      break
    case "settings":
      page = <Settings section={route.section} onMenu={openMenu} />
      break
    case "pulls":
      page = <Pulls onMenu={openMenu} />
      break
    case "runs":
      page = <Runs onMenu={openMenu} />
      break
    case "issues":
      page = <Issues onMenu={openMenu} />
      break
    case "activity":
      page = <Activity onMenu={openMenu} />
      break
    case "new":
      page = <NewThread hostId={route.hostId} project={route.project} onMenu={openMenu} />
      break
    default:
      page = <NewThread hostId={null} project={null} onMenu={openMenu} />
  }

  return (
    <TooltipProvider>
      <div className="flex h-full">
        <div className="hidden w-[272px] shrink-0 border-r md:block">
          <Sidebar route={route} />
        </div>
        <div
          className={cn(
            "fixed inset-0 z-40 bg-black/40 transition-opacity md:hidden",
            drawer ? "opacity-100" : "pointer-events-none opacity-0",
          )}
          onClick={() => setDrawer(false)}
          aria-hidden="true"
        />
        <div
          className={cn(
            "fixed inset-y-0 left-0 z-50 w-[85vw] max-w-[320px] border-r shadow-xl transition-transform md:hidden",
            drawer ? "translate-x-0" : "-translate-x-full",
          )}
        >
          <Sidebar route={route} onClose={() => setDrawer(false)} />
        </div>
        <main className="flex min-w-0 flex-1">{page}</main>
      </div>
      <CommandPalette />
      <ConfirmHost />
      <PromptHost />
      <Toaster />
    </TooltipProvider>
  )
}
