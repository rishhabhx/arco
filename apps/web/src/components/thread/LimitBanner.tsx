/** a thread held by its account's usage limit: when it resets, going on then by itself, or moving to another account. */
import type { HostView } from "@arco/client"
import type { SessionInfo } from "@arco/core/types"
import { Clock } from "lucide-react"
import { Button } from "../../ui/button.tsx"
import { Menu, MenuItem, MenuLabel } from "../../ui/menu.tsx"
import { toast, toastError } from "../../ui/toast.tsx"
import { useChoices } from "./TargetPicker.tsx"

export function LimitBanner({ host, s }: { host: HostView; s: SessionInfo }) {
  const choices = useChoices(host.conn)
  if (s.meta.blocker !== "usage limit") return null
  const reset = (s.meta.limitReset as { at?: number } | null | undefined)?.at ?? null
  const armed = s.meta.resumeAtReset === true
  const others =
    choices?.accounts.filter((a) => a.provider === s.agent && a.id !== s.accountId && a.signedIn !== false) ?? []
  const operate = host.host.scopes.includes("operate")
  return (
    <div className="mx-auto mb-2 flex w-full max-w-3xl flex-wrap items-center gap-2 rounded-xl border border-warning/40 bg-warning/10 px-3 py-2 text-[13px]">
      <Clock className="size-4 text-warning" />
      <span className="flex-1">
        Usage limit reached
        {reset
          ? `; it resets ${new Date(reset).toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" })}`
          : ""}
        .{armed ? " It goes on by itself then." : ""}
      </span>
      {operate && reset && (
        <Button
          variant="outline"
          size="xs"
          onClick={() =>
            host.conn
              .request("session.resumeAtReset", { id: s.id, on: !armed })
              .then(() => toast(armed ? "It won't go on by itself" : "It goes on when the limit resets"))
              .catch(toastError)
          }
        >
          {armed ? "Don't resume" : "Resume at reset"}
        </Button>
      )}
      {operate && others.length > 0 && (
        <Menu
          side="top"
          trigger={
            <Button variant="primary" size="xs">
              Move to another account
            </Button>
          }
        >
          <MenuLabel>Go on with</MenuLabel>
          {others.map((a) => (
            <MenuItem
              key={a.id}
              onClick={() =>
                host.conn
                  .request("session.switch", { id: s.id, accountId: a.id })
                  .then(() => toast(`Going on with ${a.label}`))
                  .catch(toastError)
              }
            >
              {a.label}
            </MenuItem>
          ))}
        </Menu>
      )}
    </div>
  )
}
