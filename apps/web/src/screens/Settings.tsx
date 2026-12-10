/** settings: this device (appearance, notifications) and the hosts it's paired with. more sections come with phase 3. */
import { Bell, Monitor, MonitorSmartphone, Moon, PanelLeft, Plus, Sun, Trash2 } from "lucide-react"
import { useState } from "react"
import { useLocal } from "../lib/local.ts"
import { askNotifications } from "../lib/notify.ts"
import { setTheme, type ThemePref, useTheme } from "../lib/theme.ts"
import { navigate } from "../router.ts"
import { catalog, useHosts, useObservable } from "../state.ts"
import { ConnDot } from "../components/sidebar/Sidebar.tsx"
import { Button } from "../ui/button.tsx"
import { cn } from "../ui/cn.ts"
import { confirm } from "../ui/dialog.tsx"
import type { HostView } from "@arco/client"

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="mb-8">
      <h2 className="mb-3 text-sm font-medium text-muted-foreground">{title}</h2>
      <div className="divide-y rounded-xl border bg-card">{children}</div>
    </section>
  )
}

function Row({
  title,
  detail,
  children,
}: {
  title: React.ReactNode
  detail?: React.ReactNode
  children?: React.ReactNode
}) {
  return (
    <div className="flex items-center gap-4 px-4 py-3">
      <div className="min-w-0 flex-1">
        <div className="text-sm">{title}</div>
        {detail && <div className="mt-0.5 text-xs text-muted-foreground">{detail}</div>}
      </div>
      {children}
    </div>
  )
}

function HostRow({ h }: { h: HostView }) {
  const st = useObservable(h.conn.state)
  return (
    <Row
      title={
        <span className="flex items-center gap-2">
          <MonitorSmartphone className="size-4 text-muted-foreground" />
          {h.host.label}
          <ConnDot state={st} />
        </span>
      }
      detail={`${h.host.url} · ${h.host.scopes.join(", ")}${st.version ? ` · arco ${st.version}` : ""}${st.error && st.phase !== "live" ? ` · ${st.error}` : ""}`}
    >
      <Button
        variant="ghost"
        size="icon-sm"
        onClick={async () => {
          const ok = await confirm({
            title: `Forget ${h.host.label}?`,
            body: "This device stops connecting to it. It stays paired on the host until removed there (arco devices rm).",
            confirm: "Forget",
            danger: true,
          })
          if (ok) await catalog.forget(h.host.hostId)
        }}
      >
        <Trash2 />
      </Button>
    </Row>
  )
}

export function Settings({ onMenu }: { onMenu?: () => void }) {
  const theme = useTheme()
  const hosts = useHosts()
  const [notify, setNotify] = useLocal("notify", true)
  const [perm, setPerm] = useState(typeof Notification === "undefined" ? "denied" : Notification.permission)
  const themes: { id: ThemePref; label: string; icon: typeof Sun }[] = [
    { id: "light", label: "Light", icon: Sun },
    { id: "dark", label: "Dark", icon: Moon },
    { id: "system", label: "System", icon: Monitor },
  ]
  return (
    <div className="flex h-full min-w-0 flex-1 flex-col">
      <header className="safe-top flex h-12 shrink-0 items-center gap-2 border-b px-3">
        {onMenu && (
          <Button variant="ghost" size="icon-sm" onClick={onMenu} className="md:hidden">
            <PanelLeft />
          </Button>
        )}
        <span className="text-sm font-medium">Settings</span>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-2xl px-4 py-8">
          <Section title="Appearance">
            <Row title="Theme">
              <div className="flex rounded-lg border p-0.5">
                {themes.map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => setTheme(t.id)}
                    className={cn(
                      "flex h-7 items-center gap-1.5 rounded-md px-2.5 text-[13px]",
                      theme === t.id ? "bg-accent text-foreground" : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    <t.icon className="size-3.5" />
                    {t.label}
                  </button>
                ))}
              </div>
            </Row>
          </Section>
          <Section title="Notifications">
            <Row
              title={
                <span className="flex items-center gap-2">
                  <Bell className="size-4 text-muted-foreground" /> When a thread needs you or finishes
                </span>
              }
              detail={
                perm === "granted"
                  ? "While arco is open in this browser."
                  : perm === "denied"
                    ? "This browser blocks notifications for this site."
                    : "Allow notifications to be told."
              }
            >
              {perm === "granted" ? (
                <input
                  type="checkbox"
                  checked={notify}
                  onChange={(e) => setNotify(e.target.checked)}
                  className="size-4 accent-[var(--primary)]"
                />
              ) : perm !== "denied" ? (
                <Button variant="primary" onClick={() => askNotifications().then(setPerm)}>
                  Allow
                </Button>
              ) : null}
            </Row>
          </Section>
          <Section title="Hosts">
            {hosts.map((h) => (
              <HostRow key={h.host.hostId} h={h} />
            ))}
            <Row title="Add a host" detail="Pair another machine with this device.">
              <Button onClick={() => navigate("/add")}>
                <Plus /> Add
              </Button>
            </Row>
          </Section>
        </div>
      </div>
    </div>
  )
}
