/** settings: this device's own (general), then each host's, chosen on the left; a host picker when there are several. */
import { Blocks, Cable, ChartColumn, FolderGit2, Info, PanelLeft, Settings2, Smartphone, UserRound } from "lucide-react"
import type { ReactNode } from "react"
import { useLocal } from "../../lib/local.ts"
import { navigate } from "../../router.ts"
import { useHosts } from "../../state.ts"
import { Button } from "../../ui/button.tsx"
import { cn } from "../../ui/cn.ts"
import { About } from "./About.tsx"
import { Accounts } from "./Accounts.tsx"
import { Devices } from "./Devices.tsx"
import { General } from "./General.tsx"
import { Integrations } from "./Integrations.tsx"
import { HostPicker } from "./parts.tsx"
import { Projects } from "./Projects.tsx"
import { Skills } from "./Skills.tsx"
import { Usage } from "./Usage.tsx"

const SECTIONS: { id: string; label: string; icon: ReactNode; host: boolean }[] = [
  { id: "general", label: "General", icon: <Settings2 />, host: false },
  { id: "accounts", label: "Accounts", icon: <UserRound />, host: true },
  { id: "usage", label: "Usage", icon: <ChartColumn />, host: true },
  { id: "projects", label: "Projects", icon: <FolderGit2 />, host: true },
  { id: "devices", label: "Devices", icon: <Smartphone />, host: true },
  { id: "skills", label: "Skills & plugins", icon: <Blocks />, host: true },
  { id: "integrations", label: "Integrations", icon: <Cable />, host: true },
  { id: "about", label: "About", icon: <Info />, host: true },
]

export function Settings({ section, onMenu }: { section: string; onMenu?: () => void }) {
  const hosts = useHosts()
  const [hostId, setHostId] = useLocal<string | null>("settings.host", null)
  const host = hosts.find((h) => h.host.hostId === hostId) ?? hosts[0]
  const cur = SECTIONS.find((s) => s.id === section) ?? SECTIONS[0]!
  let page: ReactNode = null
  if (!cur.host) page = <General />
  else if (host)
    page =
      cur.id === "accounts" ? (
        <Accounts host={host} />
      ) : cur.id === "usage" ? (
        <Usage host={host} />
      ) : cur.id === "projects" ? (
        <Projects host={host} />
      ) : cur.id === "devices" ? (
        <Devices host={host} />
      ) : cur.id === "skills" ? (
        <Skills host={host} />
      ) : cur.id === "integrations" ? (
        <Integrations host={host} />
      ) : (
        <About host={host} />
      )
  return (
    <div className="flex h-full min-w-0 flex-1 flex-col">
      <header className="safe-top flex h-12 shrink-0 items-center gap-2 border-b px-3">
        {onMenu && (
          <Button variant="ghost" size="icon-sm" onClick={onMenu} className="md:hidden">
            <PanelLeft />
          </Button>
        )}
        <span className="text-sm font-medium">Settings</span>
        <span className="text-sm text-muted-foreground">/ {cur.label}</span>
        <span className="flex-1" />
        {cur.host && host && <HostPicker host={host} onChange={setHostId} />}
      </header>
      <div className="flex min-h-0 flex-1 flex-col md:flex-row">
        <nav className="flex shrink-0 gap-0.5 overflow-x-auto border-b p-2 md:w-52 md:flex-col md:border-b-0 md:border-r">
          {SECTIONS.map((s) => (
            <button
              key={s.id}
              type="button"
              onClick={() => navigate(`/settings/${s.id}`, true)}
              className={cn(
                "flex h-8 shrink-0 items-center gap-2 rounded-md px-2.5 text-[13px] [&_svg]:size-4",
                s.id === cur.id
                  ? "bg-accent text-foreground"
                  : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
              )}
            >
              {s.icon}
              {s.label}
            </button>
          ))}
        </nav>
        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto max-w-3xl px-4 py-8">{page}</div>
        </div>
      </div>
    </div>
  )
}
