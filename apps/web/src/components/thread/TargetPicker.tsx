/**
 * what a chat's next turn runs on: agent, account, model and effort (chat.target). the choices come from the host
 * (agents.models, account.overview), asked once per connection.
 */
import type { Connection } from "@arco/client"
import type { ChatTarget } from "@arco/core/chat/types"
import { Check, ChevronDown, Gauge } from "lucide-react"
import { useEffect, useState } from "react"
import { cn } from "../../ui/cn.ts"
import { Menu, MenuItem, MenuLabel, MenuSeparator } from "../../ui/menu.tsx"
import { toastError } from "../../ui/toast.tsx"

interface ModelList {
  agent: string
  models: { id: string; label: string; efforts: string[] | null }[]
  efforts: string[]
}
interface Account {
  id: string
  provider: string
  label: string
  isDefault: boolean
  signedIn: boolean | null
  installed: boolean
}

const choices = new WeakMap<Connection, Promise<{ models: ModelList[]; accounts: Account[] }>>()

export function useChoices(conn: Connection) {
  const [v, setV] = useState<{ models: ModelList[]; accounts: Account[] } | null>(null)
  useEffect(() => {
    let p = choices.get(conn)
    if (!p) {
      p = Promise.all([
        conn.request("agents.models", {}).catch(() => []),
        conn.request("account.overview", {}).catch(() => []),
      ]).then(([models, accounts]) => ({ models: models as ModelList[], accounts: accounts as Account[] }))
      choices.set(conn, p)
      p.then((r) => {
        if (!r.models.length) choices.delete(conn)
      })
    }
    let live = true
    p.then((r) => live && setV(r))
    return () => {
      live = false
    }
  }, [conn])
  return v
}

export const AGENT_LABEL: Record<string, string> = {
  claude: "Claude Code",
  codex: "Codex",
  opencode: "OpenCode",
  antigravity: "Antigravity",
  grok: "Grok",
  fx: "fx",
  shell: "Shell",
}

export function TargetPicker({
  conn,
  sessionId,
  target,
  onChange,
  disabled,
}: {
  conn: Connection
  /** the chat whose target this is; without it, onChange is how a change is told. */
  sessionId?: string
  target: ChatTarget
  onChange?: (t: ChatTarget) => void
  disabled?: boolean
}) {
  const c = useChoices(conn)
  const set = (patch: Partial<ChatTarget>) => {
    const next = { ...target, ...patch }
    onChange?.(next)
    if (sessionId) conn.request("chat.target", { id: sessionId, ...patch }).catch(toastError)
  }
  const list = c?.models.find((m) => m.agent === target.agent)
  const model = list?.models.find((m) => m.id === target.model)
  const efforts = model?.efforts ?? list?.efforts ?? []
  const agents = [
    ...new Set([
      ...(c?.models.map((m) => m.agent) ?? []),
      ...(c?.accounts.filter((a) => a.installed).map((a) => a.provider) ?? []),
    ]),
  ]
  const accounts = c?.accounts.filter((a) => a.provider === target.agent) ?? []
  const trigger = (label: string, extra?: string) => (
    <button
      type="button"
      disabled={disabled}
      className="inline-flex h-7 max-w-52 items-center gap-1 rounded-md px-2 text-[13px] text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
    >
      <span className="truncate">{label}</span>
      {extra && <span className="text-muted-foreground/70">{extra}</span>}
      <ChevronDown className="size-3.5 shrink-0" />
    </button>
  )
  return (
    <div className="flex min-w-0 items-center">
      <Menu trigger={trigger(model?.label ?? target.model ?? AGENT_LABEL[target.agent] ?? target.agent)} side="top">
        <MenuLabel>Agent</MenuLabel>
        {agents.map((a) => (
          <MenuItem
            key={a}
            icon={<Check className={cn(a !== target.agent && "opacity-0")} />}
            onClick={() => set({ agent: a as ChatTarget["agent"], model: null, effort: null, accountId: null })}
          >
            {AGENT_LABEL[a] ?? a}
          </MenuItem>
        ))}
        {list && list.models.length > 0 && (
          <>
            <MenuSeparator />
            <MenuLabel>Model</MenuLabel>
            <MenuItem icon={<Check className={cn(target.model && "opacity-0")} />} onClick={() => set({ model: null })}>
              Default
            </MenuItem>
            {list.models.map((m) => (
              <MenuItem
                key={m.id}
                icon={<Check className={cn(m.id !== target.model && "opacity-0")} />}
                onClick={() => set({ model: m.id })}
              >
                {m.label}
              </MenuItem>
            ))}
          </>
        )}
        {accounts.length > 1 && (
          <>
            <MenuSeparator />
            <MenuLabel>Account</MenuLabel>
            {accounts.map((a) => (
              <MenuItem
                key={a.id}
                icon={
                  <Check
                    className={cn((target.accountId ?? accounts.find((x) => x.isDefault)?.id) !== a.id && "opacity-0")}
                  />
                }
                hint={a.signedIn === false ? "signed out" : undefined}
                onClick={() => set({ accountId: a.id })}
              >
                {a.label}
              </MenuItem>
            ))}
          </>
        )}
      </Menu>
      {efforts.length > 0 && (
        <Menu trigger={trigger(target.effort ?? "effort")} side="top">
          <MenuLabel>Effort</MenuLabel>
          <MenuItem icon={<Check className={cn(target.effort && "opacity-0")} />} onClick={() => set({ effort: null })}>
            Default
          </MenuItem>
          {efforts.map((e) => (
            <MenuItem
              key={e}
              icon={<Gauge className={cn(e !== target.effort && "opacity-30")} />}
              onClick={() => set({ effort: e })}
            >
              {e}
            </MenuItem>
          ))}
        </Menu>
      )}
    </div>
  )
}
