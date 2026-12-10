/**
 * the devices paired with a host and how they reach it: pair another (a one-time link and its QR code, for what
 * scope), rename or cut one off, and whether the host listens and at which addresses.
 */
import type { HostView } from "@arco/client"
import { Copy, Laptop, Pencil, Plus, ShieldOff, Smartphone, Waypoints, Wifi } from "lucide-react"
import { useEffect, useMemo, useState } from "react"
import { encode } from "uqr"
import { Button } from "../../ui/button.tsx"
import { cn } from "../../ui/cn.ts"
import { confirm, Dialog } from "../../ui/dialog.tsx"
import { RelativeTime } from "../../ui/misc.tsx"
import { askText } from "../../ui/prompt.tsx"
import { toast, toastError } from "../../ui/toast.tsx"
import { can, Loading, NeedsScope, Row, Section, useAsk } from "./parts.tsx"

export function QrCode({ text, className }: { text: string; className?: string }) {
  const qr = useMemo(() => encode(text, { ecc: "M", border: 2 }), [text])
  const n = qr.size
  let d = ""
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (qr.data[y]?.[x]) d += `M${x},${y}h1v1h-1z`
  return (
    <svg
      viewBox={`0 0 ${n} ${n}`}
      className={cn("rounded-lg bg-white", className)}
      shapeRendering="crispEdges"
      role="img"
      aria-label="QR code"
    >
      <path d={d} fill="#000" />
    </svg>
  )
}

const SCOPES = [
  { id: "read", label: "Watch", hint: "Sees threads and changes; can't start or answer anything." },
  { id: "operate", label: "Operate", hint: "Starts, answers, merges and reviews; can't type into terminals." },
  { id: "full", label: "Full", hint: "Everything, terminals and settings included." },
] as const

function PairDialog({ host, open, onClose }: { host: HostView; open: boolean; onClose: () => void }) {
  const [scope, setScope] = useState<"read" | "operate" | "full">("operate")
  const [link, setLink] = useState<{ urls: string[]; expiresAt: number } | null>(null)
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    if (!open) setLink(null)
  }, [open])
  useEffect(() => {
    if (!link) return
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [link])
  const make = () =>
    host.conn
      .request("devices.pair", { scope, label: undefined })
      .then((r) => setLink({ urls: r.urls, expiresAt: r.expiresAt }))
      .catch(toastError)
  const left = link ? Math.max(0, Math.round((link.expiresAt - now) / 1000)) : 0
  const url = link?.urls[0] ?? ""
  const local = /^https?:\/\/(127\.|localhost|\[::1\])/.test(url)
  const relayed = url.includes("&relay=")
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !o && onClose()}
      title="Pair a device"
      description="Open the link on the other device, or scan the code. It works once."
    >
      {!link ? (
        <div className="flex flex-col gap-2">
          {SCOPES.map((s) => (
            <button
              key={s.id}
              type="button"
              onClick={() => setScope(s.id)}
              className={cn(
                "rounded-lg border px-3 py-2 text-left",
                scope === s.id ? "border-primary bg-primary/5" : "hover:bg-accent/50",
              )}
            >
              <div className="text-sm font-medium">{s.label}</div>
              <div className="text-xs text-muted-foreground">{s.hint}</div>
            </button>
          ))}
          <div className="mt-2 flex justify-end">
            <Button variant="primary" onClick={make}>
              Make a link
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-col items-center gap-3">
          <QrCode text={url} className="size-56" />
          <div className="flex w-full items-center gap-2 rounded-lg border bg-muted px-2 py-1.5">
            <span className="min-w-0 flex-1 truncate font-mono text-xs">{url}</span>
            <Button
              variant="ghost"
              size="icon-sm"
              onClick={() => {
                void navigator.clipboard?.writeText(url)
                toast("Link copied")
              }}
            >
              <Copy />
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">
            {left > 0
              ? `Works for ${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")} more`
              : "Expired: make another"}
          </p>
          {local && relayed && (
            <p className="rounded-md bg-muted px-3 py-2 text-xs text-muted-foreground">
              A device with the arco web app open anywhere can paste this link: it pairs through the host's relay.
            </p>
          )}
          {local && !relayed && (
            <p className="rounded-md bg-warning/10 px-3 py-2 text-xs">
              This address only works on the host itself. For a phone, give the host an address other devices reach
              (Tailscale: arco serve on --tailscale).
            </p>
          )}
        </div>
      )}
    </Dialog>
  )
}

/** the relay devices reach this host through from anywhere, end to end encrypted: set, changed or left. */
function RelayRow({
  host,
  relay,
  admin,
  onChange,
}: {
  host: HostView
  relay: { url: string; connected: boolean; error: string | null } | null
  admin: boolean
  onChange: () => void
}) {
  const set = async (value: string | null) => {
    try {
      await host.conn.request("remote.set", { relay: value })
      toast(value ? "Relay set" : "Relay removed")
    } catch (e) {
      toastError(e)
    }
    onChange()
    // its connection to the relay takes a moment.
    setTimeout(onChange, 1500)
  }
  const edit = async () => {
    const url = await askText({
      title: relay ? "Change the relay" : "Reach this host through a relay",
      body: "Devices reach this host through the relay from anywhere, without an open port. It carries their connections end to end encrypted with this host's key, and can't read them.",
      value: relay?.url ?? "https://",
      confirm: "Save",
    })
    if (url?.trim()) await set(url.trim())
  }
  return (
    <Row
      icon={<Waypoints />}
      title={relay ? (relay.connected ? "Relay connected" : "Relay not connected") : "No relay"}
      detail={
        relay
          ? `${relay.url}${relay.error && !relay.connected ? ` · ${relay.error}` : ""}`
          : "Only devices that reach the addresses above can connect."
      }
    >
      {admin && (
        <>
          <Button variant="ghost" size="sm" onClick={edit}>
            {relay ? "Change" : "Add a relay"}
          </Button>
          {relay && (
            <Button
              variant="ghost"
              size="sm"
              onClick={async () => {
                const ok = await confirm({
                  title: "Remove the relay?",
                  body: "Devices that only reach this host through it lose their connection until it has another way in.",
                  confirm: "Remove",
                  danger: true,
                })
                if (ok) await set(null)
              }}
            >
              Remove
            </Button>
          )}
        </>
      )}
    </Row>
  )
}

export function Devices({ host }: { host: HostView }) {
  const admin = can(host, "admin")
  const status = useAsk(host, "remote.status")
  const list = useAsk(host, admin ? "devices.list" : "remote.status")
  const [pairing, setPairing] = useState(false)
  const st = status.data as any
  const devices = admin ? ((list.data as any[] | null) ?? null) : []
  return (
    <>
      <Section title="Remote access" description="Whether this host listens for devices, and where they reach it.">
        {!st ? (
          <Loading error={status.error} />
        ) : (
          <>
            <Row
              icon={<Wifi />}
              title={st.listening ? "Listening" : st.enabled ? "Not listening" : "Off"}
              detail={
                st.error ??
                `${st.bind}:${st.port}${st.tailscale ? " · Tailscale" : ""} · ${st.connected?.length ?? 0} connected now`
              }
            />
            {(st.urls ?? []).map((u: string) => (
              <Row key={u} title={<span className="font-mono text-xs">{u}</span>} />
            ))}
            <RelayRow host={host} relay={st.relay ?? null} admin={admin} onChange={status.reload} />
          </>
        )}
      </Section>
      <Section
        title="Devices"
        description="Each signs in with its own key. Removing one cuts it off at once."
        right={
          admin && (
            <Button onClick={() => setPairing(true)}>
              <Plus /> Pair a device
            </Button>
          )
        }
      >
        {!admin ? (
          <NeedsScope scope="admin" />
        ) : !devices ? (
          <Loading error={list.error} />
        ) : devices.filter((x) => !x.revokedAt).length === 0 ? (
          <Row title="No devices yet" />
        ) : (
          devices
            .filter((x) => !x.revokedAt)
            .map((x) => (
              <Row
                key={x.id}
                icon={/phone|android|ios|web/i.test(x.platform ?? "") ? <Smartphone /> : <Laptop />}
                title={
                  <span className="flex items-center gap-2">
                    {x.label}
                    {x.connected && <span className="size-2 rounded-full bg-success" />}
                    {x.id === host.host.deviceId && <span className="text-xs text-muted-foreground">this device</span>}
                  </span>
                }
                detail={
                  <>
                    {x.scopes.join(", ")} · paired <RelativeTime at={x.createdAt} />
                    {x.lastSeenAt ? (
                      <>
                        {" "}
                        · seen <RelativeTime at={x.lastSeenAt} />
                      </>
                    ) : null}
                  </>
                }
              >
                <Button
                  variant="ghost"
                  size="icon-sm"
                  onClick={async () => {
                    const label = await askText({ title: "Rename device", value: x.label, confirm: "Rename" })
                    if (label?.trim())
                      host.conn
                        .request("devices.rename", { id: x.id, label: label.trim() })
                        .then(list.reload)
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
                        title: `Remove ${x.label}?`,
                        body:
                          x.id === host.host.deviceId
                            ? "This is the device you're using: it's cut off at once."
                            : "It's cut off at once and can't connect again until paired again.",
                        confirm: "Remove",
                        danger: true,
                      })
                    )
                      host.conn
                        .request("devices.revoke", { id: x.id })
                        .then(() => {
                          toast("Device removed")
                          list.reload()
                        })
                        .catch(toastError)
                  }}
                >
                  <ShieldOff />
                </Button>
              </Row>
            ))
        )}
      </Section>
      <PairDialog
        host={host}
        open={pairing}
        onClose={() => {
          setPairing(false)
          list.reload()
        }}
      />
    </>
  )
}
