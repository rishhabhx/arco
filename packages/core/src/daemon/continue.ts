/**
 * auto-continue: a session that hits its plan's usage limit goes on by itself with the first account in the user's
 * [continue] list that can take it now, when it has that on (its own choice, else [sessions] autoContinue). on another
 * account of its own provider that can carry a conversation (Claude Code, Codex), or another model on the same one,
 * the same conversation resumes there; anywhere else the work is handed to that agent with the whole conversation
 * (handoff.ts). its resume at the reset is called off then. with no account free it waits for the reset, as before.
 */
import type { Daemon } from "../daemon.ts"
import { type Runtime, log } from "./shared.ts"
import { loadContinueTargets, sessionPref, type ContinueTarget } from "../platform/config.ts"
import { CARRY_PROVIDERS } from "../accounts/carry.ts"
import { adapterFor, detectAgents } from "../agents/adapters.ts"
import { roleOf } from "../coordination/subagents.ts"
import type { AccountInfo, AgentKind, SessionInfo } from "../types.ts"
import { accountLimits } from "./accounts.ts"
import { handoff, switchSession } from "./handoff.ts"
import { inject } from "./review.ts"
import { untilReady } from "./restore.ts"
import { scheduleLimitResume } from "./limits.ts"

/** what arco types into the conversation once it moved to another account or model. */
export function movedPrompt(from: string, to: string): string {
  return `You hit the usage limit on ${from}, so arco moved this conversation to ${to}. Continue where you left off.`
}

/** a session goes on elsewhere by itself at most this many times an hour beyond the list's length: no going round. */
const HOP_WINDOW_MS = 3_600_000

export interface ContinueChoice {
  target: ContinueTarget
  account: AccountInfo
  /** switch: the same conversation, resumed there. handoff: that agent takes the work over, given the conversation. */
  how: "switch" | "handoff"
}

/** an account in the list that can't take the work now, and why. */
export interface Passed {
  account: string
  why: string
}

/** one time a session went on elsewhere by itself (meta.autoContinues). */
export interface Hop {
  at: number
  from: string
  to: string
  model: string | null
  how: "switch" | "handoff"
  /** the session that took the work over, for a hand-off. */
  session?: string
}

const hopsOf = (i: SessionInfo): Hop[] =>
  Array.isArray(i.meta.autoContinues) ? (i.meta.autoContinues as Hop[]).filter((h) => typeof h?.at === "number") : []

/** where a session at its limit would go on now, and why each account in the list before it can't take it. */
export async function chooseContinue(
  d: Daemon,
  i: SessionInfo,
  list: ContinueTarget[] = loadContinueTargets(),
): Promise<{ choice: ContinueChoice | null; passed: Passed[] }> {
  const limits = accountLimits(d)
  const installed = await detectAgents()
  const passed: Passed[] = []
  const model = typeof i.meta.model === "string" ? i.meta.model : null
  const resumable = Boolean(i.agentSessionId) && adapterFor(i.agent).canResume(i)
  for (const t of list) {
    const pass = (why: string) => passed.push({ account: t.account, why })
    const acc = d.store.getAccount(t.account)
    if (!acc) {
      pass("arco has no such account")
      continue
    }
    const same = acc.id === i.accountId
    // its own account helps only with another model (a model's own limit, like a weekly one for the largest).
    if (same && (t.model ?? model) === model) {
      pass("it's where the session is")
      continue
    }
    if (!same && limits.get(acc.id)?.limited) {
      pass("at its limit too")
      continue
    }
    if (!installed[acc.provider as AgentKind]?.installed) {
      pass(`${adapterFor(acc.provider as AgentKind).label} isn't installed`)
      continue
    }
    if (acc.gateway && !d.gatewayKeys.has(acc.id)) {
      pass("it has no key")
      continue
    }
    const st = d.accountStatuses.get(acc.id)
    const signedIn = st ? await st.value.then((s) => s.signedIn).catch(() => null) : null
    if (signedIn === false) {
      pass("it isn't signed in")
      continue
    }
    const carry = acc.provider === i.agent && (same || CARRY_PROVIDERS.includes(acc.provider)) && resumable
    // a sub-agent's parent waits on that session: it goes on only where its own conversation can.
    if (!carry && roleOf(i)) {
      pass("a sub-agent's conversation can't move there")
      continue
    }
    return { choice: { target: t, account: acc, how: carry ? "switch" : "handoff" }, passed }
  }
  return { choice: null, passed }
}

/** whether a session at its limit is one auto-continue moves: on for it, and the kind of session that can move. */
export function willAutoContinue(i: SessionInfo): boolean {
  if (!sessionPref(i.meta, "autoContinue") || i.kind !== "task" || i.agent === "shell") return false
  if (i.meta.handedOffTo || i.meta.pipeline || i.done) return false
  const list = loadContinueTargets()
  if (!list.length) return false
  const recent = hopsOf(i).filter((h) => Date.now() - h.at < HOP_WINDOW_MS)
  return recent.length < list.length
}

const moving = new Set<string>()

/**
 * the session hit its limit: moves it, a moment later (the agent's last report and record settle first), to the first
 * account in the list that can take it. whatever happens is in its events; with none free, its resume at the reset is
 * armed again (`armed`: what it would have been).
 */
export function autoContinueLater(d: Daemon, rt: Runtime, armed: boolean) {
  const id = rt.info.id
  if (moving.has(id)) return
  moving.add(id)
  setTimeout(
    () =>
      void autoContinue(d, rt, armed)
        .catch((e) => {
          log(`session ${id}: going on elsewhere failed: ${(e as Error).message}`)
          d.store.addEvent(id, "auto_continue_failed", { message: (e as Error).message })
          d.setMeta(rt, { autoContinuing: false, resumeAtReset: armed })
          scheduleLimitResume(d)
        })
        .finally(() => moving.delete(id)),
    1500,
  )
}

async function autoContinue(d: Daemon, rt: Runtime, armed: boolean) {
  const i = rt.info
  // answered or stopped meanwhile: nothing to move.
  if (i.meta.blocker !== "usage limit" || rt.stopRequested || i.status === "stopped" || d.stopping) {
    d.setMeta(rt, { autoContinuing: false })
    return
  }
  const { choice, passed } = await chooseContinue(d, i)
  if (!choice) {
    d.store.addEvent(i.id, "auto_continue_skipped", { reason: "no account in the list can take it now", passed })
    rt.mirror.write(
      `\r\n\x1b[2m[arco] at its usage limit; no account in the list can take it now${armed ? ": it goes on when the limit resets" : ""}\x1b[0m\r\n`,
    )
    d.setMeta(rt, { autoContinuing: false, resumeAtReset: armed })
    scheduleLimitResume(d)
    return
  }
  const t = choice.target
  const from = i.accountId ?? i.agent
  const where = `${choice.account.id}${t.model ? ` (${t.model})` : ""}`
  const hop: Hop = { at: Date.now(), from, to: choice.account.id, model: t.model, how: choice.how }
  const hops = [...hopsOf(i), hop]
  rt.mirror.write(`\r\n\x1b[2m[arco] hit its usage limit on ${from}: going on with ${where}\x1b[0m\r\n`)
  if (choice.how === "switch") {
    await switchSession(d, {
      id: i.id,
      ...(choice.account.id !== i.accountId ? { accountId: choice.account.id } : {}),
      ...(t.model ? { model: t.model } : {}),
      ...(t.effort ? { effort: t.effort } : {}),
      force: true,
    })
    d.setMeta(rt, { autoContinues: hops, autoContinuing: false, resumeAtReset: false })
    d.store.addEvent(i.id, "auto_continued", { ...hop, passed })
    if (!(await untilReady(d, rt))) return
    await inject(d, rt, movedPrompt(from, where), true)
    d.setMeta(rt, { askedAt: Date.now() })
    return
  }
  const next = await handoff(d, {
    id: i.id,
    agent: choice.account.provider as AgentKind,
    accountId: choice.account.id,
    ...(t.model ? { model: t.model } : {}),
    ...(t.effort ? { effort: t.effort } : {}),
  })
  const to = d.runtimes.get(next.id)
  // the hops go with the work, so going round the list stops wherever it is.
  if (to) d.setMeta(to, { autoContinues: [...hops.slice(0, -1), { ...hop, session: next.id }] })
  d.setMeta(rt, { autoContinuing: false })
  d.store.addEvent(i.id, "auto_continued", { ...hop, session: next.id, passed })
}
