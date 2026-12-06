/** hooks from agents: turns starting and ending, prompts waiting, failures, and each agent's own records. */
import { existsSync } from "node:fs"
import type { Daemon } from "../daemon.ts"
import {
  type Runtime,
  RETRY_PROMPT,
  notificationAttention,
  externalId,
  usageChanged,
  log,
  grokKeepFile,
  queueOf,
  summarizePayload,
  LATE_REPORT_MS,
} from "./shared.ts"
import { hookCommand, paths, selfCommand } from "../platform/paths.ts"
import { ArcoError } from "../protocol.ts"
import { codexHome, codexHooksTrust, codexReviewArgv, type CodexHooksTrust } from "../agents/codexhooks.ts"
import { defaultAccountId } from "../accounts/accounts.ts"
import { antigravityPlanLimits } from "../accounts/profiles.ts"
import { isLimitError, isTransientError, retryDelayMs } from "../records/watch.ts"
import { antigravityLastText, antigravityTranscriptUsage } from "../agents/antigravity.ts"
import { grokSessionUsage, grokSetupStatus, removeGrokSetup } from "../agents/grok.ts"
import type { SessionInfo, TurnFailure, UsageInfo } from "../types.ts"
import { watchTick } from "./watching.ts"
import { nextUp } from "./prs.ts"
import { onLimit } from "./limits.ts"
import { createSession, probeScreen, scheduleProbe } from "./processes.ts"
import { codexAccounts, signingIn } from "./accounts.ts"
import { inject, checkReview } from "./review.ts"
import { hasAgentUpdates } from "./orchestrator.ts"
import { scheduleConflictScan } from "./conflicts.ts"

/** a hook from an agent arco did not start (installed globally with `arco hooks install`). */
export function onExternalHook(d: Daemon, p: { agent: string; event: string; payload: any }) {
  const pl = p.payload ?? {}
  const native = pl.session_id ?? pl.sessionID
  if (!native) return
  const id = externalId(`${p.agent}:${native}`)
  const ext = d.external.get(id)
  let attention: SessionInfo["attention"] = null
  let status: SessionInfo["status"] | null = null
  if (p.event === "Notification") {
    attention = notificationAttention(pl)
    status = "waiting"
  } else if (p.event === "PermissionRequest") {
    attention = "permission"
    status = "waiting"
  } else if (p.event === "UserPromptSubmit") status = "working"
  else if (p.event === "Stop") status = "waiting"
  if (!ext) {
    setTimeout(() => void watchTick(d), 300)
    return
  }
  const meta = {
    ...ext.meta,
    hookAttention: attention,
    hookAt: Date.now(),
    where: p.payload?.__where ?? ext.meta.where,
  }
  const next = { ...ext, status: status ?? ext.status, attention, meta, updatedAt: Date.now() }
  d.external.set(id, next)
  d.emit("session.updated", next)
}

export function onHook(d: Daemon, p: { sessionId?: string | null; agent: string; event: string; payload: any }) {
  if (!p.sessionId) return onExternalHook(d, p)
  const rt = d.runtimes.get(p.sessionId)
  if (!rt) return
  const pl = p.payload ?? {}
  d.store.addEvent(rt.info.id, `hook:${p.agent}:${p.event}`, summarizePayload(pl))
  rt.heardFromAgent = true
  // hearing from the agent means a dialog the screen showed is gone; a limit the agent itself
  // reported holds until it takes a new prompt.
  // what the dialog asked of the user goes with it: an agent started with nothing to do would show as needing input.
  if (rt.info.meta.blocker && (!rt.info.meta.blockerFrom || p.event === "UserPromptSubmit"))
    d.patch(rt, {
      ...(rt.info.attention === "input" ? { attention: null } : {}),
      meta: { ...rt.info.meta, blocker: null, blockerFrom: null, lastError: null },
    })
  if (p.event === "SessionStart") rescanSoon(d)
  if (p.agent === "codex" && p.event !== "notify") {
    rt.codexHooks = true
    rt.recordsStatus = true
    if (rt.info.meta.statusSource !== "hooks") d.setMeta(rt, { statusSource: "hooks" })
    const turn = typeof pl.turn_id === "string" && pl.turn_id ? pl.turn_id : null
    // news of a turn already over (they run in the background and can arrive late).
    if (turn && rt.codexEndedTurns.includes(turn)) return
    switch (p.event) {
      case "SessionStart":
        if (pl.session_id)
          d.patch(rt, {
            agentSessionId: pl.session_id,
            meta: { ...rt.info.meta, transcriptPath: pl.transcript_path ?? null },
          })
        break
      case "UserPromptSubmit":
        if (turn && rt.codexAskedTurns.includes(turn)) break
        rt.turnPrompt = null
        d.patch(rt, { status: "working", attention: null })
        break
      case "PermissionRequest":
        if (turn) rt.codexAskedTurns = [...rt.codexAskedTurns.slice(-19), turn]
        d.patch(rt, { status: "waiting", attention: "permission" })
        // nothing reports the answer: the screen says when the prompt is gone (it may have seen it already).
        if (rt.turnPrompt !== "shown") rt.turnPrompt = "reported"
        scheduleProbe(d, rt)
        break
      // a turn ends: done (Stop), or cut short with Esc (Interrupt).
      case "Stop":
      case "Interrupt":
        endCodexTurn(
          d,
          rt,
          turn,
          typeof pl.last_assistant_message === "string" && pl.last_assistant_message ? pl.last_assistant_message : null,
        )
        break
    }
    return
  }
  if (p.agent === "antigravity") return onAntigravityHook(d, rt, p.event, pl)
  if (p.agent === "grok") return onGrokHook(d, rt, p.event, pl)
  // arco's ACP bridge reports turns the way Claude Code's hooks do.
  if (p.agent === "claude" || p.agent === "acp") {
    switch (p.event) {
      case "SessionStart":
        d.patch(rt, {
          agentSessionId: pl.session_id ?? rt.info.agentSessionId,
          meta: { ...rt.info.meta, transcriptPath: pl.transcript_path ?? null },
          // started with nothing to do: it waits at its prompt (with a prompt, its first turn starts next).
          ...(rt.info.status === "starting" && !rt.info.prompt && !rt.resumed ? { status: "waiting" as const } : {}),
        })
        break
      case "UserPromptSubmit":
        d.patch(rt, { status: "working", attention: null })
        break
      // a turn ends: done (Stop), or cut short (Interrupt: Esc, a denied permission, a rewind).
      case "Stop":
      case "Interrupt": {
        const last = typeof pl.last_assistant_message === "string" ? pl.last_assistant_message : null
        const now = Date.now()
        d.patch(rt, {
          status: "waiting",
          attention: null,
          meta: { ...rt.info.meta, lastTurnAt: now, ...(last ? { lastMessage: last, lastMessageAt: now } : {}) },
        })
        afterTurn(d, rt)
        break
      }
      // instead of Stop when an API error ended the turn.
      case "StopFailure": {
        const last =
          typeof pl.last_assistant_message === "string" && pl.last_assistant_message.trim()
            ? pl.last_assistant_message
            : null
        onStopFailure(d, rt, String(pl.error ?? "unknown"), String(pl.error_details ?? ""), last)
        break
      }
      case "Notification": {
        const msg = String(pl.message ?? "")
        d.patch(rt, {
          status: "waiting",
          attention: notificationAttention(pl),
          meta: { ...rt.info.meta, lastNotification: msg },
        })
        break
      }
    }
  } else if (p.agent === "codex") {
    const type = String(pl.type ?? "")
    const threadId: string | null = pl["thread-id"] ?? pl.thread_id ?? null
    const turnId: string | null = typeof pl["turn-id"] === "string" ? pl["turn-id"] : null
    const known = rt.info.agentSessionId
    // its hooks say when turns end, with the same turn ids.
    if (rt.codexHooks || (turnId && rt.codexEndedTurns.includes(turnId))) return
    // Codex's TUI also runs short helper threads (no rollout) whose turn ends arrive here too;
    // only the session's own thread counts.
    if (threadId && known && threadId !== known) return
    if (/approval|permission/i.test(type)) {
      d.patch(rt, { status: "waiting", attention: "permission" })
      return
    }
    const finish = () => {
      if (rt.codexHooks || (turnId && rt.codexEndedTurns.includes(turnId))) return
      if (turnId) rt.codexEndedTurns = [...rt.codexEndedTurns.slice(-19), turnId]
      d.patch(rt, {
        status: "waiting",
        attention: null,
        // with records the id comes from the rollout, which is always the real thread.
        agentSessionId: rt.info.agentSessionId ?? (d.watcher ? null : threadId),
        meta: {
          ...rt.info.meta,
          lastMessage: pl["last-assistant-message"] ?? null,
          lastMessageAt: Date.now(),
          lastTurnAt: Date.now(),
        },
      })
      afterTurn(d, rt)
    }
    if (threadId && !known && d.watcher) {
      // not matched to its rollout yet: read the records first, so a helper thread's turn end
      // doesn't end the session's turn.
      rescanSoon(d)
      setTimeout(() => {
        const now = rt.info.agentSessionId
        if (!now || now === threadId) finish()
      }, 1500)
      return
    }
    finish()
  }
}

/** a Codex turn its hooks say ended, counted once. */
export function endCodexTurn(d: Daemon, rt: Runtime, turn: string | null, last: string | null) {
  if (turn) rt.codexEndedTurns = [...rt.codexEndedTurns.slice(-19), turn]
  rt.turnPrompt = null
  const now = Date.now()
  d.patch(rt, {
    status: "waiting",
    attention: null,
    meta: { ...rt.info.meta, lastTurnAt: now, ...(last ? { lastMessage: last, lastMessageAt: now } : {}) },
  })
  afterTurn(d, rt)
}

/**
 * Codex opened with arco's hooks and nothing to do, on its review of them, for the user to trust
 * them (once per account; arco never writes that trust). the session ends once Codex trusts them,
 * or once its review is answered without.
 */
export async function reviewCodexHooks(
  d: Daemon,
  id: string | null,
): Promise<{ account: string; trust: CodexHooksTrust; session: SessionInfo | null }> {
  const a = codexAccounts(d, id ?? defaultAccountId("codex"))[0]!
  const home = codexHome(a.profileDir)
  const trust = codexHooksTrust(home, hookCommand())
  if (trust.state === "trusted") return { account: a.id, trust, session: null }
  const open = signingIn(d).get(a.id)
  if (open)
    throw new ArcoError("invalid_state", `${a.id} has a sign-in or review open in ${open}.`, `arco attach ${open}`)
  const s = await createSession(
    d,
    { agent: "codex", cwd: paths.home, worktree: false, title: `review hooks ${a.id}`, accountId: a.id, kind: "login" },
    { argv: codexReviewArgv(hookCommand(), paths.home, a.gateway) },
  )
  const rt = d.rt(s.id)
  let asked = false
  const timer = setInterval(() => {
    if (!rt.pty || rt.pty.exited) return clearInterval(timer)
    if (rt.info.meta.blocker === "hooks review") asked = true
    const trusted = codexHooksTrust(home, hookCommand()).state === "trusted"
    if (!trusted && !(asked && !rt.info.meta.blocker)) return
    clearInterval(timer)
    rt.stopRequested = true
    rt.pty.kill()
  }, 1000)
  return { account: a.id, trust, session: s }
}

/**
 * agy's hooks: SessionStart before the first model call, PreInvocation before every model call,
 * Stop when the agent loop stops. each names the conversation; the session's is the first one seen,
 * and hooks of its own sub-agents' conversations are left out.
 */
export function onAntigravityHook(d: Daemon, rt: Runtime, event: string, pl: any) {
  // the agent moved on: whatever prompt was up has been answered.
  rt.turnPrompt = null
  const conv = typeof pl.conversationId === "string" && pl.conversationId ? pl.conversationId : null
  // agy's own sub-agents work in conversations of their own under the same root: only the root
  // speaks for the session.
  const root = typeof pl.rootConversationId === "string" && pl.rootConversationId ? pl.rootConversationId : null
  if (conv && root && conv !== root) return
  const known = rt.info.agentSessionId
  if (conv && known && conv !== known) return
  if (conv && !known) {
    d.patch(rt, {
      agentSessionId: conv,
      meta: { ...rt.info.meta, transcriptPath: typeof pl.transcriptPath === "string" ? pl.transcriptPath : null },
    })
  } else if (typeof pl.transcriptPath === "string" && pl.transcriptPath !== rt.info.meta.transcriptPath) {
    d.setMeta(rt, { transcriptPath: pl.transcriptPath })
  }
  switch (event) {
    case "SessionStart":
    case "PreInvocation":
      if (rt.info.status !== "working" || rt.info.attention) d.patch(rt, { status: "working", attention: null })
      break
    case "Stop": {
      // still going (a continuation, or sub-agents of its own at work): not the end of the turn.
      if (pl.fullyIdle === false || pl.continuationActive === true) break
      const file = typeof rt.info.meta.transcriptPath === "string" ? rt.info.meta.transcriptPath : null
      const last = file ? antigravityLastText(file) : null
      const now = Date.now()
      const usage = antigravityUsage(d, file, now)
      d.patch(rt, {
        status: "waiting",
        attention: null,
        meta: {
          ...rt.info.meta,
          lastTurnAt: now,
          ...(last ? { lastMessage: last, lastMessageAt: now } : {}),
          ...(usage ? { usage } : {}),
        },
      })
      afterTurn(d, rt)
      refreshAntigravityLimits(d)
      break
    }
  }
}

/** a session's tokens from its transcript, with the plan's limits as `agy usage` last gave them. */
export function antigravityUsage(d: Daemon, file: string | null, now: number): UsageInfo | null {
  const t = file ? antigravityTranscriptUsage(file) : null
  const limits = d.agyLimits.limits
  if (!t && !limits) return null
  return {
    model: t?.model ?? null,
    tokens: t?.tokens ?? null,
    tokensSource: t ? "reported" : "unknown",
    costUSD: null,
    costSource: "unknown",
    costNote: null,
    limits,
    limitsSource: limits ? "reported" : "unknown",
    plan: null,
    updatedAt: now,
  }
}

/** re-read the plan's limits after a turn, at most every 10 minutes (`agy usage` takes seconds). */
export function refreshAntigravityLimits(d: Daemon) {
  const l = d.agyLimits
  if (l.pending || Date.now() - l.at < 10 * 60_000) return
  l.pending = true
  void antigravityPlanLimits()
    .then((limits) => {
      l.at = Date.now()
      if (!limits) return
      l.limits = limits
      for (const rt of d.runtimes.values()) {
        if (rt.info.agent !== "antigravity" || !rt.info.meta.lastTurnAt) continue
        const u = (rt.info.meta.usage as UsageInfo | undefined) ?? antigravityUsage(d, null, l.at)
        if (u) d.setMeta(rt, { usage: { ...u, limits, limitsSource: "reported", updatedAt: l.at } })
      }
    })
    .catch(() => {})
    .finally(() => {
      l.pending = false
    })
}

/**
 * grok's hooks (Claude-style events, camelCase payloads). the session id is the one arco gave it
 * with --session-id; SessionStart corrects it if grok chose another, and other sessions' hooks
 * (its own sub-agents') are left out.
 */
export function onGrokHook(d: Daemon, rt: Runtime, event: string, pl: any) {
  const sid = typeof (pl.sessionId ?? pl.session_id) === "string" ? String(pl.sessionId ?? pl.session_id) : null
  const known = rt.info.agentSessionId
  if (event === "SessionStart") {
    if (sid && sid !== known) d.patch(rt, { agentSessionId: sid })
    return
  }
  if (sid && known && sid !== known) return
  // the agent moved on: whatever prompt was up has been answered.
  if (event !== "Notification") rt.turnPrompt = null
  switch (event) {
    case "UserPromptSubmit":
      d.patch(rt, { status: "working", attention: null })
      break
    // a turn ends: done (Stop), cut short (StopCancelled: an interrupt, a declined permission, the
    // turn limit), or on an API error (StopFailure).
    case "Stop":
    case "StopCancelled":
    case "StopFailure": {
      readGrokUsage(d, rt)
      const said = pl.lastAssistantMessage ?? pl.last_assistant_message
      const last = typeof said === "string" && said.trim() ? said : null
      if (event === "StopFailure") {
        onStopFailure(d, rt, String(pl.error ?? ""), String(pl.errorDetails ?? pl.error_details ?? ""), last)
        break
      }
      const now = Date.now()
      d.patch(rt, {
        status: "waiting",
        attention: null,
        meta: { ...rt.info.meta, lastTurnAt: now, ...(last ? { lastMessage: last, lastMessageAt: now } : {}) },
      })
      afterTurn(d, rt)
      break
    }
    case "Notification": {
      const msg = String(pl.message ?? "")
      const attention = notificationAttention({
        notification_type: pl.notificationType ?? pl.notification_type,
        message: msg,
      })
      if (attention === "permission") {
        // nothing reports the answer: the screen shows when the prompt is gone. a report of one already on screen
        // (perhaps answered just now) leaves it to the screen too.
        if (rt.turnPrompt !== "shown") rt.turnPrompt = "reported"
        scheduleProbe(d, rt)
        // moments after a prompt was answered on screen, a report may be that one's, late (a hook runs as a process
        // of its own and can start slowly), or a new prompt's: the screen tells, and raises it only if one is up.
        if (Date.now() - rt.promptAnsweredAt < LATE_REPORT_MS) break
      }
      d.patch(rt, { status: "waiting", attention, meta: { ...rt.info.meta, lastNotification: msg } })
      break
    }
  }
}

/** the session's tokens and cost as grok keeps them, read as a turn ends (and once more, in case grok writes them just after). */
export function readGrokUsage(d: Daemon, rt: Runtime) {
  const read = () => {
    const id = rt.info.agentSessionId
    const usage = id ? grokSessionUsage(id, rt.info.worktreePath) : null
    if (usage && usageChanged(rt.info.meta.usage as UsageInfo | undefined, usage)) d.setMeta(rt, { usage })
  }
  read()
  setTimeout(read, 1500)
}

/** new records were just written (a session started or a turn ended): read them now. */
export function rescanSoon(d: Daemon) {
  if (!d.watcher) return
  d.watcher.requestFull()
  setTimeout(() => void watchTick(d), 700)
}

/**
 * arco's grok hooks and MCP table are there only while arco runs grok (a session adds them as it
 * starts), unless the user installed them to stay: while any hook of the user's exists, grok asks
 * for folder trust in nearly every folder, arco's sessions or not.
 */
export function releaseGrokSetup(d: Daemon, all = false) {
  if (existsSync(grokKeepFile())) return
  if (!all && [...d.runtimes.values()].some((r) => r.info.agent === "grok" && r.pty && !r.pty.exited)) return
  // only entries that run this arco: another arco's (an installed one, while this is a test or a
  // checkout) may be in use by its sessions, or installed to stay.
  if (!grokSetupStatus(selfCommand(), hookCommand()).some((e) => e.state === "installed")) return
  const r = removeGrokSetup()
  if (r.hooks.changed || r.mcp.changed) log("grok: no arco session runs grok; arco's hooks file and MCP entry removed")
}

/**
 * a turn ended on an API error (Claude's and grok's StopFailure): the plan's limit makes the session
 * limited until it takes a new prompt; any other error marks the turn failed.
 */
export function onStopFailure(d: Daemon, rt: Runtime, error: string, details: string, last: string | null) {
  const now = Date.now()
  const meta = { ...rt.info.meta, lastTurnAt: now, ...(last ? { lastMessage: last, lastMessageAt: now } : {}) }
  // the agent's own last message often already says it, details included.
  const text = last && details && last.includes(details) ? last : [details, last].filter(Boolean).join(" · ")
  if (isLimitError(error, text)) {
    d.patch(
      rt,
      {
        status: "waiting",
        attention: "input",
        meta: {
          ...meta,
          blocker: "usage limit",
          blockerFrom: "hook",
          lastError: (details || last || error).slice(0, 500),
        },
      },
      "blocked",
    )
    onLimit(d, rt, [details, last, error])
  } else {
    d.patch(rt, { status: "waiting", attention: null, meta })
    failTurn(d, rt, error, text || error)
  }
  afterTurn(d, rt)
}

/**
 * the turn ended on an error other than the plan's limit: it shows as failed. after a passing one
 * (a per-minute rate limit, an overloaded server) arco asks the agent once to go on, a little
 * later, unless someone does first.
 */
export function failTurn(d: Daemon, rt: Runtime, error: string, message: string) {
  const at = Date.now()
  const retry = isTransientError(error, message) && rt.autoRetries === 0 && rt.info.kind === "task"
  const retryAt = retry ? at + retryDelayMs(message) : null
  const failed: TurnFailure = { error, message: message.replace(/\s+/g, " ").trim().slice(0, 500), at, retryAt }
  cancelRetry(rt)
  d.patch(
    rt,
    { status: "waiting", attention: retry ? null : "error", meta: { ...rt.info.meta, turnFailed: failed } },
    "turn_failed",
  )
  if (retryAt) rt.retryTimer = setTimeout(() => void retryTurn(d, rt), retryAt - at)
}

export function cancelRetry(rt: Runtime) {
  if (rt.retryTimer) clearTimeout(rt.retryTimer)
  rt.retryTimer = null
}

export async function retryTurn(d: Daemon, rt: Runtime) {
  rt.retryTimer = null
  const failed = rt.info.meta.turnFailed as TurnFailure | null | undefined
  if (!failed?.retryAt || rt.info.status !== "waiting" || !rt.pty || rt.pty.exited) return
  rt.autoRetries++
  try {
    await inject(d, rt, RETRY_PROMPT, true)
    // given work again: until it takes it, it's working on that, not failed.
    d.patch(rt, { attention: null, meta: { ...rt.info.meta, turnFailed: null, askedAt: Date.now() } }, "turn_retried")
  } catch {
    // a dialog is up, or the agent is gone: it's for a person now.
    d.patch(rt, { attention: "error", meta: { ...rt.info.meta, turnFailed: { ...failed, retryAt: null } } })
  }
}

export function afterTurn(d: Daemon, rt: Runtime) {
  if (!rt.info.meta.turnFailed) rt.autoRetries = 0
  // when the turn ended, for sub-agents: one that ended after it was last given work has finished.
  // a turn that ends also ends any run of crash recoveries (continueSessions).
  d.setMeta(rt, { turnEndedAt: Date.now(), recoveries: null })
  void d.checkpoint(rt)
  // news on its pull request that came mid-turn, else the next queued message.
  if (typeof rt.info.meta.prPending === "string" || queueOf(rt.info).length || hasAgentUpdates(rt))
    setTimeout(() => void nextUp(d, rt), 1500)
  rescanSoon(d)
  // a turn can end because a plan limit was hit; only the screen says so.
  if (rt.pty && !rt.pty.exited) setTimeout(() => void probeScreen(d, rt).catch(() => {}), 600)
  if (rt.info.repoPath) scheduleConflictScan(d, rt.info.repoPath)
  if (rt.info.kind === "review") checkReview(d, rt)
  d.pipelines.onTurnEnd(rt.info.id)
}
