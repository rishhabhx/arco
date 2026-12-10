/** a host's agent accounts: which are signed in, which is each agent's default, adding, signing in and removing. */
import type { HostView } from "@arco/client"
import { KeyRound, LogIn, LogOut, Plus, Star, Trash2, UserRound } from "lucide-react"
import { useState } from "react"
import { AGENT_LABEL } from "../../components/thread/TargetPicker.tsx"
import { navigate, threadPath } from "../../router.ts"
import { Button } from "../../ui/button.tsx"
import { confirm, Dialog } from "../../ui/dialog.tsx"
import { Menu, MenuItem, MenuSeparator } from "../../ui/menu.tsx"
import { askText } from "../../ui/prompt.tsx"
import { toast, toastError } from "../../ui/toast.tsx"
import { can, Loading, NeedsScope, Row, Section, useAsk } from "./parts.tsx"

const PROVIDERS = ["claude", "codex", "opencode", "antigravity", "grok"] as const

function KeyDialog({ host, id, onDone }: { host: HostView; id: string | null; onDone: () => void }) {
  const [key, setKey] = useState("")
  return (
    <Dialog
      open={id != null}
      onOpenChange={(o) => !o && onDone()}
      title="API key"
      description="Kept on the host, in the account's own profile. It isn't shown again."
    >
      <form
        onSubmit={(e) => {
          e.preventDefault()
          if (!id || !key.trim()) return
          host.conn
            .request("account.setKey", { id, key: key.trim() })
            .then(() => {
              toast("Key saved")
              setKey("")
              onDone()
            })
            .catch(toastError)
        }}
      >
        <input
          type="password"
          autoComplete="off"
          value={key}
          onChange={(e) => setKey(e.target.value)}
          className="h-9 w-full rounded-[var(--radius-control)] border border-input bg-transparent px-3 font-mono text-sm outline-none focus:border-ring"
        />
        <div className="mt-4 flex justify-end gap-2">
          <Button variant="ghost" onClick={onDone}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" disabled={!key.trim()}>
            Save
          </Button>
        </div>
      </form>
    </Dialog>
  )
}

export function Accounts({ host }: { host: HostView }) {
  const { data, error, reload } = useAsk(host, "account.list", { status: true })
  const [keyFor, setKeyFor] = useState<string | null>(null)
  const admin = can(host, "admin")
  const act = (p: Promise<unknown>, done: string) =>
    p
      .then(() => {
        toast(done)
        reload()
      })
      .catch(toastError)

  const add = async (provider: string) => {
    const label = await askText({
      title: `New ${AGENT_LABEL[provider] ?? provider} account`,
      value: "",
      placeholder: "work, personal…",
      confirm: "Add",
    })
    if (!label?.trim()) return
    host.conn
      .request("account.add", { provider: provider as any, label: label.trim() })
      .then((a: any) => {
        toast(`Added ${a?.label ?? label}: sign in next`)
        reload()
      })
      .catch(toastError)
  }
  const login = (id: string) =>
    host.conn
      .request("account.login", { id })
      .then((s) => {
        if (can(host, "terminal")) navigate(threadPath(host.host.hostId, s.id))
        else toast("Signing in started on the host: finish it there (this device can't type into terminals)")
      })
      .catch(toastError)

  return (
    <>
      <Section
        title="Accounts"
        description="Each agent's accounts on this host. A thread runs on its agent's default unless you choose another."
        right={
          admin && (
            <Menu
              align="end"
              trigger={
                <Button>
                  <Plus /> Add account
                </Button>
              }
            >
              {PROVIDERS.map((p) => (
                <MenuItem key={p} onClick={() => add(p)}>
                  {AGENT_LABEL[p]}
                </MenuItem>
              ))}
            </Menu>
          )
        }
      >
        {!data ? (
          <Loading error={error} />
        ) : (
          data.map((a) => {
            const st = a.status
            return (
              <Row
                key={a.id}
                icon={<UserRound />}
                title={
                  <span className="flex items-center gap-2">
                    {a.label}
                    <span className="text-xs text-muted-foreground">{AGENT_LABEL[a.provider] ?? a.provider}</span>
                    {a.isDefault && <Star className="size-3.5 fill-warning text-warning" />}
                  </span>
                }
                detail={[
                  st?.signedIn === true
                    ? `Signed in${st.email ? ` as ${st.email}` : ""}`
                    : st?.signedIn === false
                      ? "Signed out"
                      : "Sign-in unknown",
                  st?.plan,
                  a.gateway ? `via ${a.gateway}` : null,
                  a.running ? `${a.running} running` : null,
                  a.signingIn ? "signing in…" : null,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              >
                {admin && (
                  <Menu
                    align="end"
                    trigger={
                      <Button variant="ghost" size="sm">
                        Manage
                      </Button>
                    }
                  >
                    {!a.isDefault && (
                      <MenuItem
                        icon={<Star />}
                        onClick={() =>
                          act(host.conn.request("account.default", { id: a.id }), `${a.label} is the default`)
                        }
                      >
                        Make default
                      </MenuItem>
                    )}
                    {a.gateway ? (
                      <MenuItem icon={<KeyRound />} onClick={() => setKeyFor(a.id)}>
                        Set API key
                      </MenuItem>
                    ) : (
                      <MenuItem icon={<LogIn />} onClick={() => login(a.id)}>
                        {st?.signedIn ? "Sign in again" : "Sign in"}
                      </MenuItem>
                    )}
                    {!a.gateway && st?.signedIn && (
                      <MenuItem
                        icon={<LogOut />}
                        onClick={() => act(host.conn.request("account.logout", { id: a.id }), "Signed out")}
                      >
                        Sign out
                      </MenuItem>
                    )}
                    <MenuSeparator />
                    <MenuItem
                      icon={<Trash2 />}
                      danger
                      onClick={async () => {
                        if (
                          await confirm({
                            title: `Remove ${a.label}?`,
                            body: "Its threads stay. Its profile folder stays too unless removed by hand.",
                            confirm: "Remove",
                            danger: true,
                          })
                        )
                          act(host.conn.request("account.remove", { id: a.id }), "Account removed")
                      }}
                    >
                      Remove
                    </MenuItem>
                  </Menu>
                )}
              </Row>
            )
          })
        )}
      </Section>
      {!admin && <NeedsScope scope="admin" />}
      <KeyDialog host={host} id={keyFor} onDone={() => setKeyFor(null)} />
    </>
  )
}
