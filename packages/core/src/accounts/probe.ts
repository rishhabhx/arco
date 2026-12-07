/**
 * asks an account's agent about the account directly, without a prompt, so no model is called: who it's signed in
 * as, the plan, how much of the plan's limits is used and when each resets, and the models it offers. Claude Code
 * answers over stream-json (initialize, get_usage), Codex over its app-server (account/read, account/rateLimits/read,
 * model/list). the agent's own sign-in does the asking: arco never reads or sends a token. the other agents have no
 * such question to ask; their limits come from their records, as before.
 */
import path from "node:path"
import { mkdirSync } from "node:fs"
import { AcpConnection } from "../agents/acp.ts"
import { ClaudeStream, QUIET_CLAUDE, STREAM_JSON } from "../agents/claude-stream.ts"
import { paths } from "../platform/paths.ts"
import { windowName } from "../records/opencode.ts"
import { VERSION } from "../version.ts"
import type { AccountInfo, AccountProbe, AccountModel, UsageInfo } from "../types.ts"
import { accountEnv } from "./accounts.ts"

/** the agents arco can ask. */
export const PROBED_PROVIDERS = ["claude", "codex"] as const

export const canProbe = (a: AccountInfo) => !a.gateway && (PROBED_PROVIDERS as readonly string[]).includes(a.provider)

/** where the agents are asked from: a folder of arco's, so no project's settings or instructions are read. */
function probeDir(): string {
  const dir = path.join(paths.home, "probe")
  mkdirSync(dir, { recursive: true })
  return dir
}

const envFor = (a: AccountInfo): Record<string, string> => {
  const env = { ...(process.env as Record<string, string>), ...accountEnv(a) }
  // the probe isn't one of arco's sessions.
  delete env.ARCO_SESSION_ID
  return env
}

/** asks the account's agent; null for an agent arco can't ask. */
export async function probeAccount(a: AccountInfo, timeoutMs = 25_000): Promise<AccountProbe | null> {
  if (!canProbe(a)) return null
  const probe = a.provider === "claude" ? probeClaude(a) : probeCodex(a)
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${a.provider} didn't answer in ${timeoutMs / 1000} s`)), timeoutMs)
  })
  try {
    return await Promise.race([probe.result, late])
  } catch (e) {
    return {
      email: null,
      org: null,
      plan: null,
      limits: null,
      models: null,
      source: a.provider === "claude" ? "claude get_usage" : "codex app-server",
      at: Date.now(),
      error: (e as Error)?.message ?? String(e),
    }
  } finally {
    clearTimeout(timer)
    probe.stop()
  }
}

/** Claude Code's windows, by the name get_usage gives them. */
const CLAUDE_WINDOWS: Record<string, { name: string; minutes: number }> = {
  five_hour: { name: "5h", minutes: 300 },
  seven_day: { name: "weekly", minutes: 10_080 },
  seven_day_opus: { name: "weekly opus", minutes: 10_080 },
  seven_day_sonnet: { name: "weekly sonnet", minutes: 10_080 },
}

/** get_usage's rate_limits as plan-limit windows. */
export function claudeLimits(rateLimits: any): UsageInfo["limits"] {
  if (!rateLimits || typeof rateLimits !== "object") return null
  const out: NonNullable<UsageInfo["limits"]> = []
  for (const [key, w] of Object.entries(CLAUDE_WINDOWS)) {
    const v = rateLimits[key]
    if (!v || typeof v !== "object") continue
    const used = typeof v.utilization_precise === "number" ? v.utilization_precise : v.utilization
    if (typeof used !== "number") continue
    const at = typeof v.resets_at === "string" ? Date.parse(v.resets_at) : NaN
    out.push({
      name: w.name,
      usedPercent: used,
      windowMinutes: w.minutes,
      resetsAt: Number.isFinite(at) ? at : null,
    })
  }
  return out.length ? out : null
}

/** initialize's models as choices. */
export function claudeModels(models: any): AccountModel[] | null {
  if (!Array.isArray(models)) return null
  return models
    .filter((m) => typeof m?.value === "string")
    .map((m) => ({
      id: m.value,
      label: typeof m.displayName === "string" ? m.displayName : m.value,
      efforts: Array.isArray(m.supportedEffortLevels) ? m.supportedEffortLevels.map(String) : null,
      isDefault: m.value === "default",
    }))
}

function probeClaude(a: AccountInfo) {
  const c = new ClaudeStream([...STREAM_JSON, ...QUIET_CLAUDE], { cwd: probeDir(), env: envFor(a) })
  const result = (async (): Promise<AccountProbe> => {
    const init = await c.control({ subtype: "initialize" })
    const usage = await c.control({ subtype: "get_usage" }).catch(() => null)
    const acct = init?.account ?? {}
    const str = (v: unknown) => (typeof v === "string" && v ? v : null)
    return {
      email: str(acct.email),
      org: str(acct.organization),
      plan: str(acct.subscriptionType) ?? str(usage?.subscription_type),
      limits: usage?.rate_limits_available ? claudeLimits(usage.rate_limits) : null,
      models: claudeModels(init?.models),
      source: "claude get_usage",
      at: Date.now(),
      error: usage ? null : "Claude Code didn't say how much of the plan is used",
    }
  })()
  return {
    result,
    stop: () => {
      c.close()
      setTimeout(() => c.kill(), 2000)
    },
  }
}

/** a Codex rate-limit window as a plan-limit window (its reset is in seconds). */
function codexWindow(w: any, fallback: string): NonNullable<UsageInfo["limits"]>[number] | null {
  if (!w || typeof w.usedPercent !== "number") return null
  const at = typeof w.resetsAt === "number" ? (w.resetsAt < 1e12 ? w.resetsAt * 1000 : w.resetsAt) : null
  return {
    name: windowName(w.windowDurationMins) ?? fallback,
    usedPercent: w.usedPercent,
    windowMinutes: typeof w.windowDurationMins === "number" ? w.windowDurationMins : null,
    resetsAt: at,
  }
}

/** account/rateLimits/read's snapshot as plan-limit windows. */
export function codexLimits(snapshot: any): UsageInfo["limits"] {
  const out = [codexWindow(snapshot?.primary, "primary"), codexWindow(snapshot?.secondary, "secondary")].filter(
    (w): w is NonNullable<typeof w> => w !== null,
  )
  return out.length ? out : null
}

/** model/list's models as choices (the hidden ones left out). */
export function codexModels(list: any): AccountModel[] | null {
  if (!Array.isArray(list?.data)) return null
  return list.data
    .filter((m: any) => typeof m?.model === "string" && !m.hidden)
    .map((m: any) => ({
      id: m.model,
      label: typeof m.displayName === "string" ? m.displayName : m.model,
      efforts: Array.isArray(m.supportedReasoningEfforts)
        ? m.supportedReasoningEfforts.map((e: any) => String(e?.reasoningEffort ?? e))
        : null,
      isDefault: Boolean(m.isDefault),
    }))
}

function probeCodex(a: AccountInfo) {
  const c = new AcpConnection(
    ["codex", "app-server"],
    { cwd: probeDir(), env: envFor(a) },
    {
      notify: () => {},
      request: async (method) => {
        throw new Error(`arco doesn't answer ${method} here`)
      },
    },
  )
  const result = (async (): Promise<AccountProbe> => {
    await c.request("initialize", { clientInfo: { name: "arco", title: "arco", version: VERSION }, capabilities: null })
    c.notify("initialized", undefined)
    const [account, limits, models] = await Promise.all([
      c.request("account/read", { refreshToken: false }).catch(() => null),
      c.request("account/rateLimits/read", undefined).catch(() => null),
      c.request("model/list", {}).catch(() => null),
    ])
    const acct = account?.account
    const str = (v: unknown) => (typeof v === "string" && v ? v : null)
    return {
      email: str(acct?.email),
      org: str(acct?.workspaceName),
      plan: str(acct?.planType) ?? str(limits?.rateLimits?.planType),
      limits: codexLimits(limits?.rateLimits),
      models: codexModels(models),
      source: "codex app-server",
      at: Date.now(),
      error: limits ? null : "Codex didn't say how much of the plan is used",
    }
  })()
  return { result, stop: () => c.kill() }
}
