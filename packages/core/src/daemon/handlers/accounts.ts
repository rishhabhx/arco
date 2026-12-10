/** the daemon's requests about accounts and sign-ins, usage, the agents installed, and the doctor. */
import path from "node:path"
import { rmSync } from "node:fs"
import type { Daemon } from "../../daemon.ts"
import { who, type Handler } from "../shared.ts"
import { paths } from "../../platform/paths.ts"
import { ArcoError } from "../../protocol.ts"
import { adapterFor, detectAgents } from "../../agents/adapters.ts"
import {
  addAccount,
  defaultAccountId,
  loginArgv,
  logoutArgv,
  signInAgainNote,
  signOut,
} from "../../accounts/accounts.ts"
import { loadUserConfig } from "../../platform/config.ts"
import { summarizeUsage } from "../../accounts/usage.ts"
import { runDoctor } from "../../platform/doctor.ts"
import { cleanKey, forgetGatewayKey, GATEWAYS, gatewayStatus, saveGatewayKey } from "../../accounts/gateways.ts"
import { type AgentModels, EFFORT_AGENTS, listModels } from "../../accounts/profiles.ts"
import type { AccountInfo, AccountProvider, AccountStatus, AgentKind, Gateway } from "../../types.ts"
import { accountLimits, busyByAccount, signingIn, statusOf, type AccountLimit } from "../accounts.ts"
import { createSession } from "../processes.ts"
import { accountProbes, probedLimits } from "../probes.ts"

/** an account as listed: its agents running, a sign-in in progress, and (when asked) who it's signed in as. */
export type AccountRow = AccountInfo & { running: number; signingIn: string | null; status?: AccountStatus }

/** an account as an agent choosing where to run work sees it (list_accounts): no email, its limit and models. */
export interface AccountOverview {
  id: string
  provider: AccountProvider
  label: string
  isDefault: boolean
  gateway: Gateway | null
  /** its agent is installed on this machine. */
  installed: boolean
  /** null: arco can't tell. */
  signedIn: boolean | null
  plan: string | null
  /** its agents starting, working or waiting now. */
  running: number
  limit: AccountLimit
  /** the models its agent offers (null: not asked, or it didn't say in time). */
  models: string[] | null
}

/** a promise's value, or `fallback` once `ms` pass. */
function within<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return Promise.race([p.catch(() => fallback), new Promise<T>((r) => setTimeout(() => r(fallback), ms))])
}

export function accountsHandlers(d: Daemon) {
  return {
    "account.list": async (_c, p: { status?: boolean; refresh?: boolean }): Promise<AccountRow[]> => {
      const busy = busyByAccount(d)
      const pending = signingIn(d)
      const accounts = d.store.listAccounts()
      const row = (a: AccountInfo) => ({ ...a, running: busy.get(a.id) ?? 0, signingIn: pending.get(a.id) ?? null })
      if (!p?.status) return accounts.map(row)
      // who each is signed in as, asked of every agent at once.
      const statuses = await Promise.all(accounts.map((a) => statusOf(d, a, Boolean(p.refresh))))
      return accounts.map((a, i) => ({ ...row(a), status: statuses[i] }))
    },
    // every account with what an agent needs to choose one: signed in, busy, near its limit, its models.
    "account.overview": async (_c, p: { models?: boolean }): Promise<AccountOverview[]> => {
      const accounts = d.store.listAccounts()
      const busy = busyByAccount(d)
      const limits = accountLimits(d)
      const installed = await detectAgents()
      const unknown: AccountStatus = {
        signedIn: null,
        method: null,
        email: null,
        plan: null,
        org: null,
        source: "",
        checkedAt: 0,
      }
      const statuses = await Promise.all(accounts.map((a) => within(statusOf(d, a, false), 8000, unknown)))
      const providers = [...new Set(accounts.map((a) => a.provider))]
      const models = new Map<string, string[] | null>()
      if (p?.models)
        await Promise.all(
          providers.map(async (pr) => {
            const m = installed[pr as AgentKind]?.installed
              ? await within(listModels(pr as AgentKind), 6000, null)
              : null
            models.set(pr, m ? m.models.map((x) => x.id) : null)
          }),
        )
      return accounts.map((a, i) => ({
        id: a.id,
        provider: a.provider,
        label: a.label,
        isDefault: a.isDefault,
        gateway: a.gateway,
        installed: Boolean(installed[a.provider as AgentKind]?.installed),
        signedIn: a.gateway ? d.gatewayKeys.has(a.id) : statuses[i]!.signedIn,
        plan: statuses[i]!.plan,
        running: busy.get(a.id) ?? 0,
        limit: limits.get(a.id) ?? { limited: false, resetAt: null, usedPercent: null, source: "unknown" },
        models: models.get(a.provider) ?? null,
      }))
    },
    "account.add": (_c, p: { provider: AccountProvider; label: string; inherit?: boolean; gateway?: Gateway | null }) =>
      addAccount(d.store, p.provider, p.label, { inherit: p.inherit, gateway: p.gateway ?? null }),
    // a gateway account's API key: kept where gateways.ts says, never sent back.
    "account.setKey": async (_c, p: { id: string; key: string }) => {
      const a = d.store.getAccount(p.id)
      if (!a) throw new ArcoError("not_found", `No account ${p.id}.`, "arco account ls")
      if (!a.gateway)
        throw new ArcoError(
          "invalid_arguments",
          `${a.id} signs in with ${adapterFor(a.provider).label}'s own login, not a key.`,
          `arco account login ${a.id}`,
        )
      const key = cleanKey(p.key)
      // asked of the gateway first: a key it refuses isn't kept. one it can't be asked about is.
      const check = await gatewayStatus(a, { key, store: "file" })
      if (check.signedIn === false)
        throw new ArcoError(
          "key_refused",
          `${GATEWAYS[a.gateway].label} refused that key; nothing was saved.`,
          `arco account key ${a.id}`,
        )
      const store = await saveGatewayKey(a, key)
      d.gatewayKeys.set(a.id, key)
      d.accountStatuses.delete(a.id)
      return { id: a.id, gateway: a.gateway, store, status: await statusOf(d, a, true) }
    },
    "account.remove": async (_c, p: { id: string; deleteProfile?: boolean }) => {
      const a = d.store.getAccount(p.id)
      if (!a) throw new ArcoError("not_found", `No account ${p.id}.`, "arco account ls")
      if (a.profileDir === null)
        throw new ArcoError("invalid_arguments", "The default account is your normal login; arco can't remove it.")
      if (a.gateway) {
        await forgetGatewayKey(a)
        d.gatewayKeys.delete(a.id)
      }
      d.store.deleteAccount(a.id)
      if (p.deleteProfile && a.profileDir) rmSync(a.profileDir, { recursive: true, force: true })
      return { ok: true }
    },
    "account.default": (_c, p: { id: string }) => {
      const a = d.store.getAccount(p.id)
      if (!a) throw new ArcoError("not_found", `No account ${p.id}.`, "arco account ls")
      d.store.setDefaultAccount(a.provider, a.id)
      return { ok: true }
    },
    "account.login": async (_c, p: { id: string; cwd?: string; force?: boolean }) => {
      const a = d.store.getAccount(p.id) ?? d.store.getAccount(defaultAccountId(p.id as AccountProvider))
      if (!a) throw new ArcoError("not_found", `No account ${p.id}.`, "arco account ls")
      if (a.gateway)
        throw new ArcoError(
          "uses_key",
          `${a.id} runs through ${GATEWAYS[a.gateway].label}: it takes an API key, not a sign-in.`,
          `arco account key ${a.id}`,
        )
      // one sign-in at a time per account: asking again opens the one in progress.
      const pending = signingIn(d).get(a.id)
      if (pending) return d.view(d.rt(pending))
      if (!p.force) {
        const st = await statusOf(d, a, true)
        if (st.signedIn) {
          throw new ArcoError(
            "already_signed_in",
            `${a.id} is already signed in${who(st)}. Signing in again replaces that login. ${signInAgainNote(a.provider)}`,
            `arco account login ${a.id} --force`,
          )
        }
      }
      return createSession(
        d,
        {
          agent: a.provider,
          cwd: p.cwd ?? paths.home,
          worktree: false,
          title: `login ${a.id}`,
          accountId: a.id,
          kind: "login",
        },
        { argv: loginArgv(a.provider) },
      )
    },
    "account.logout": async (_c, p: { id: string; cwd?: string }) => {
      const a = d.store.getAccount(p.id) ?? d.store.getAccount(defaultAccountId(p.id as AccountProvider))
      if (!a) throw new ArcoError("not_found", `No account ${p.id}.`, "arco account ls")
      if (a.gateway) {
        // signing a gateway account out forgets its key; the key itself stays valid at the gateway.
        await forgetGatewayKey(a)
        d.gatewayKeys.delete(a.id)
        d.accountStatuses.delete(a.id)
        return { session: null, status: await statusOf(d, a, true) }
      }
      const cmd = logoutArgv(a.provider)
      if (!cmd)
        throw new ArcoError(
          "unsupported",
          `${adapterFor(a.provider).label} signs in and out on its own; arco can't sign it out.`,
        )
      if (signingIn(d).get(a.id))
        throw new ArcoError(
          "busy",
          `A sign-in for ${a.id} is still running; finish or stop it first.`,
          `arco stop ${signingIn(d).get(a.id)}`,
        )
      if (cmd.interactive) {
        // it asks which sign-in to remove: a session, like a sign-in.
        const session = await createSession(
          d,
          {
            agent: a.provider,
            cwd: p.cwd ?? paths.home,
            worktree: false,
            title: `logout ${a.id}`,
            accountId: a.id,
            kind: "login",
          },
          { argv: cmd.argv },
        )
        return { session, status: null }
      }
      const r = await signOut(a)
      d.accountStatuses.delete(a.id)
      if (!r) throw new ArcoError("not_found", `${cmd.argv.join(" ")} didn't run (is ${a.provider} installed?).`)
      const status = await statusOf(d, a, true)
      if (status.signedIn)
        throw new ArcoError(
          "failed",
          `${cmd.argv.join(" ")} ran, but ${a.id} is still signed in${who(status)}: ${r.out.trim().split(/\r?\n/).pop() ?? ""}`,
        )
      return { session: null, status }
    },
    "agents.detect": () => detectAgents(),
    /** each installed agent's models (with labels) and effort levels, for a model picker; where each list came from. */
    "agents.models": async (_c, p: { agent?: AgentKind }): Promise<AgentModels[]> => {
      const installed = await detectAgents()
      const agents = (p?.agent ? [p.agent] : EFFORT_AGENTS.concat(["opencode"])).filter((a) => installed[a]?.installed)
      const lists = await Promise.all(agents.map((a) => within(listModels(a), 8000, null)))
      return lists.filter((x): x is AgentModels => x !== null)
    },
    doctor: (_c, p: { cwd?: string }) =>
      runDoctor({
        cwd: path.resolve(String(p?.cwd ?? ".")),
        accounts: d.store.listAccounts(),
        colorsKnown: Boolean(d.colors),
      }),
    "usage.summary": (_c, p: { repoPath?: string | null }) => {
      const u = summarizeUsage(d.allSessions(), {
        repoPath: p?.repoPath ? path.resolve(String(p.repoPath)) : null,
        windowHours: loadUserConfig().watch.windowHours,
      })
      // an account's limits as its agent said them when asked, when that's newer than its records.
      for (const r of u.accounts) {
        const probed = probedLimits(d, r.key, r.limitsAt ?? 0)
        if (probed) Object.assign(r, { limits: probed.limits, limitsSource: "reported", limitsAt: probed.at })
      }
      return u
    },
    /**
     * what each account's agent says about it when asked: email, plan, limits and models (Claude Code, Codex). stale
     * ones are asked again in the background; `refresh` asks now and waits.
     */
    "account.probes": (_c, p: { ids?: string[]; refresh?: boolean }) =>
      accountProbes(d, {
        ids: Array.isArray(p?.ids) ? p.ids.map(String) : undefined,
        refresh: Boolean(p?.refresh),
        wait: Boolean(p?.refresh),
      }),
  } satisfies Record<string, Handler>
}
