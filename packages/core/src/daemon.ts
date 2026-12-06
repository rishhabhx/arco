/**
 * arcod: the local daemon that owns every agent process.
 *
 * Agents run in PTYs owned by this process, not by the TUI, so closing the dashboard or a terminal
 * never kills an agent. Any number of clients can attach to a session at once (the TUI's embedded
 * pane, several external terminals); they all see the same screen. The PTY size follows the client
 * that most recently typed or claimed focus.
 */
import net from "node:net"
import path from "node:path"
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync, appendFileSync, rmSync } from "node:fs"
import { Store } from "./store.ts"
import { ensureDir, paths, selfCommand, socketPath } from "./paths.ts"
import { ArcoError, encodeData, encodeJson, FRAME_DATA, FrameDecoder, type Message, type Request } from "./protocol.ts"
import { VERSION } from "./version.ts"
import { isCompiled } from "./release.ts"
import { cleanupMovedAside } from "./update.ts"
import { Mirror, ptyBackend, PtyProcess } from "./pty.ts"
import { mergeColors, parseColors, ReplyGate, type TerminalColors } from "./replies.ts"
import { adapterFor, detectAgents, newAgentSessionId, resolveArgv, type LaunchContext } from "./adapters.ts"
import { codexHome, codexHooksTrust, codexReviewArgv, type CodexHooksTrust } from "./codexhooks.ts"
import {
  accountEnv,
  accountStatus,
  agentHome,
  CARRY_PROVIDERS,
  carryConversation,
  codexProviderOf,
  defaultAccountId,
  ensureDefaultAccounts,
  findConversation,
  PROVIDERS,
  providerForAgent,
  recordCarried,
  resolveAccount,
  watchRoots,
} from "./accounts.ts"
import * as G from "./git.ts"
import { listSkills, type ScopeRef } from "./skills.ts"
import { catalogList, catalogsExist, readIndex, refreshCatalogs, writeIndex } from "./catalog.ts"
import { detectStack } from "./stack.ts"
import { inspectPluginSource, installPlugin, listPlugins, PLUGIN_AGENTS, type Home, type PluginAgent, type PluginResult } from "./plugins.ts"
import { loadRepoConfig, loadUserConfig, sessionPref } from "./config.ts"
import { antigravityPlanLimits, EFFORT_AGENTS, isTaskType, loadSettings, resolveTask, TASK_TYPES } from "./profiles.ts"
import { resetFromLimits, resetFromText, type LimitReset } from "./limits.ts"
import { desktopCommand, noticeKind, noticeText, notifyIcon, ntfyRequest, summarize, type Notice, type NotifyKind } from "./notify.ts"
import { holdAwake, type AwakeHold } from "./awake.ts"
import { mergePrNews, prNews, prNotice, prPrompt, PR_FIELDS, readPr, wakesAgent, type PrNews, type PrSnapshot } from "./prwatch.ts"
import { recordTurn } from "./turns.ts"
import { refreshModelManifest } from "./manifest.ts"
import { checkSchedule, dueAfter, parseEvery, type ScheduleDef } from "./schedules.ts"
import { nameTask } from "./naming.ts"
import { warmWorktree } from "./warm.ts"
import { DEFAULT_ACP_COMMANDS } from "./acp.ts"
import { handoffPrompt } from "./handoff.ts"
import { BUILTIN_PIPELINES, PipelineEngine, resolvePipeline } from "./pipeline.ts"
import { feedbackPrompt, pickReviewer, readReview, reviewPrompt } from "./review.ts"
import { AgentWatcher, isLimitError, isTransientError, retryDelayMs, type Observed } from "./watch.ts"
import { findRepos, samePath } from "./projects.ts"
import {
  childState,
  childView,
  finalMessage,
  reportKey,
  roleOf,
  SUBAGENT_LIMITS,
  SUBAGENT_ROLES,
  subagentPrompt,
  type SubagentTask,
} from "./subagents.ts"
import { antigravityLastText, antigravityTranscriptUsage } from "./antigravity.ts"
import { grokSessionUsage, grokSetupStatus, removeGrokSetup } from "./grok.ts"
import { gatewayEnv, GATEWAYS, loadGatewayKey } from "./gateways.ts"
import { sessionsHandlers } from "./daemon/handlers/sessions.ts"
import { projectsHandlers } from "./daemon/handlers/projects.ts"
import { workHandlers } from "./daemon/handlers/work.ts"
import { accountsHandlers } from "./daemon/handlers/accounts.ts"
import { skillsHandlers } from "./daemon/handlers/skills.ts"
import {
  LIVE_STATUSES,
  type AccountInfo,
  type AccountStatus,
  type AgentKind,
  type ConflictReport,
  type CreateSessionParams,
  type ProjectInfo,
  type ProjectRepo,
  type ProjectView,
  type SessionInfo,
  type TurnFailure,
  type UsageInfo,
} from "./types.ts"
import {
  type Conn,
  type Channel,
  type Runtime,
  type PrWatch,
  type Continuation,
  type Launch,
  type Handler,
  ACTIVE,
  RETRY_PROMPT,
  CONTINUE_PROMPT,
  LIMIT_RESUME_PROMPT,
  LIMIT_RESUME_GRACE_MS,
  LIMIT_RESUME_RETRY_MS,
  LIMIT_RESUME_OVERDUE_MS,
  NOTICE_GATHER_MS,
  NOTICE_REPEAT_MS,
  NOTICE_LOOKING_MS,
  AWAKE_GRACE_MS,
  PR_POLL_MS,
  PR_MAX_COMMENT_WAKES,
  PR_MAX_FAILURES,
  SCHEDULE_TICK_MS,
  CONTINUE_LIMIT,
  CONTINUE_WINDOW_MS,
  BLOCKERS,
  TURN_PROMPTS,
  notificationAttention,
  externalId,
  usageChanged,
  log,
  shortId,
  colorsFile,
  grokKeepFile,
  loadColors,
  queueOf,
  dirSize,
  readTail,
  summarizePayload,
} from "./daemon/shared.ts"

export class Daemon {
  readonly store = new Store()
  pipelines = new PipelineEngine({
    startTask: (run, step, agent, prompt) =>
      this.createSession({
        agent: agent ?? loadUserConfig().agents.default,
        cwd: run.cwd,
        worktree: true,
        prompt,
        title: `${run.pipeline}/${step.id}: ${run.task.split("\n")[0]}`.slice(0, 80),
        model: step.model,
        accountId: step.account ?? null,
        pipeline: { run: run.id, step: step.id },
        transport: step.transport,
        approve: step.approve,
      }),
    startReview: async (run, step, authorId) => {
      const rv = await this.startReview({ id: authorId, agent: step.agent ?? "auto", model: step.model, accountId: step.account ?? null })
      const rt = this.runtimes.get(rv.id)
      if (rt) this.setMeta(rt, { pipeline: { run: run.id, step: step.id } })
      return rv
    },
    applyReview: async (reviewId) => void (await this.applyReview(reviewId)),
    merge: async (id, strategy) => (await this.handlers["session.merge"]!(null as any, { id, strategy })) as { status: string; target?: string; files?: string[] },
    session: (id) => this.runtimes.get(id)?.info ?? null,
    stopSession: (id) => {
      const rt = this.runtimes.get(id)
      if (!rt) return
      rt.stopRequested = true
      rt.pty?.kill(false)
      if (!rt.pty && rt.info.status === "queued") this.patch(rt, { status: "stopped" })
    },
    changed: (run) => this.emit("run.updated", run),
    log: (msg) => log(msg),
  })
  runtimes = new Map<string, Runtime>()
  conns = new Set<Conn>()
  server: net.Server | null = null
  nextChannel = 1
  startedAt = Date.now()
  conflicts = new Map<string, ConflictReport>()
  conflictTimers = new Map<string, ReturnType<typeof setTimeout>>()
  persistTimer: ReturnType<typeof setInterval> | null = null
  stopping = false
  /** Antigravity's plan limits as `agy usage` last reported them (one account: agy signs in once). */
  agyLimits: { limits: UsageInfo["limits"]; at: number; pending: boolean } = { limits: null, at: 0, pending: false }
  /** Who each account is signed in as, asked at most every 2 minutes (or when asked to refresh). */
  accountStatuses = new Map<string, { at: number; value: Promise<AccountStatus> }>()
  /** Gateway accounts' keys, read from where they're kept as the daemon starts and kept here after. */
  gatewayKeys = new Map<string, string>()
  /** The user's terminal colours, as a dashboard or attached terminal last reported them. */
  colors: TerminalColors | null = loadColors()
  /** Agents arco did not start, keyed by their arco id. Derived from disk, never persisted. */
  external = new Map<string, SessionInfo>()
  watcher: AgentWatcher | null = null
  watchTimer: ReturnType<typeof setInterval> | null = null
  /** About hourly: reads the skill catalogs again once a day (and scouts, when the user asked for it). */
  skillsTimer: ReturnType<typeof setInterval> | null = null
  refreshing: Promise<unknown> | null = null
  watching = false
  watchExternal = true
  repoCache = new Map<string, { at: number; repoPath: string | null; root: string | null; branch: string | null; baseRef: string | null }>()

  async start() {
    ensureDir(paths.logs)
    if (process.platform !== "win32") mkdirSync(paths.home, { recursive: true, mode: 0o700 })
    ensureDefaultAccounts(this.store)
    await this.loadGatewayKeys()
    this.restoreSessions()
    this.releaseGrokSetup()
    this.pipelines.load()
    const watchCfg = loadUserConfig().watch
    if (watchCfg.enabled && process.env.ARCO_WATCH !== "0") {
      this.watchExternal = watchCfg.external && process.env.ARCO_WATCH !== "managed"
      this.watcher = new AgentWatcher({ windowMs: watchCfg.windowHours * 3_600_000 })
      this.watchTimer = setInterval(() => void this.watchTick(), 3000)
      setTimeout(() => void this.watchTick(), 200)
    }

    const sock = socketPath()
    if (process.platform !== "win32" && existsSync(sock)) rmSync(sock, { force: true })
    this.server = net.createServer((s) => this.onConnection(s))
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject)
      this.server!.listen(sock, () => resolve())
    })
    writeFileSync(paths.pidFile, String(process.pid))
    this.persistTimer = setInterval(() => {
      this.persistActivity()
      // Also picks up keepAwake changed in the settings.
      this.updateAwake()
      this.wakeSnoozed()
    }, 2000)
    this.skillsTimer = setInterval(() => void this.skillsTick(), 3_600_000)
    this.prTimer = setInterval(() => void this.watchPrs(), PR_POLL_MS)
    this.scheduleTimer = setInterval(() => void this.runSchedules().catch((e) => log("schedules", String((e as Error).message))), SCHEDULE_TICK_MS)
    setTimeout(() => void this.skillsTick(), 90_000)
    // Executables an update moved aside (Windows can't replace a running one) go once nothing runs them.
    if (isCompiled()) cleanupMovedAside()
    log(`arcod ${VERSION} listening on ${sock} (pid ${process.pid})`)
    // Only once it answers: agents starting again never hold up the clients waiting for it.
    this.continueSessions()
    this.scheduleLimitResume()
  }

  /**
   * Sessions from a previous daemon: their processes are gone, so they're detached, with their
   * last screen. One that was running is marked to continue (continueSessions).
   */
  restoreSessions() {
    for (const info of this.store.listSessions()) {
      const mirror = new Mirror(info.cols, info.rows)
      const logFile = path.join(paths.sessionDir(info.id), "output.log")
      const tail = readTail(logFile, 256 * 1024)
      if (tail) mirror.replay(tail)
      if (LIVE_STATUSES.includes(info.status)) {
        // Still live in the records: that daemon ended without stopping its sessions.
        const continuation: Continuation = { from: info.status, attention: info.attention, inSetup: info.meta.phase === "setup", at: Date.now(), cause: "lost" }
        info.status = "detached"
        info.pid = null
        info.attention = null
        info.meta = { ...info.meta, continuation }
        this.store.updateSession(info.id, { status: "detached", pid: null, attention: null, meta: info.meta })
        this.store.addEvent(info.id, "detached", { reason: "daemon ended without stopping it" })
      }
      // What happens to one marked to continue is said once that's decided.
      const note = info.status !== "detached" ? `session ${info.status}` : info.meta.continuation ? "process ended when arco restarted" : "process ended when arco restarted; resume to continue"
      mirror.write(`\r\n\x1b[0m\x1b[2m[arco] ${note}\x1b[0m\r\n`)
      const rt = this.newRuntime(info, mirror)
      if (info.status === "queued") {
        const cfg = loadRepoConfig(info.repoPath)
        rt.pendingLaunch = { resume: false, setup: info.meta.ownsWorktree ? cfg.worktree.setup : null, warm: info.meta.ownsWorktree ? cfg.worktree.warm : [] }
      }
      this.runtimes.set(info.id, rt)
    }
    this.scheduleDrain()
  }

  /**
   * Sessions the last daemon was running when it ended (an update, a restart, a crash, a reboot)
   * start again where they were: each agent resumes its conversation, and one whose turn was cut
   * short is asked to go on. One that had asked something comes back waiting, its question gone.
   * They stay detached when continuing after a restart is off for them (their own choice, else
   * [sessions] continueAfterRestart), and so does one whose daemon keeps ending unexpectedly.
   */
  continueSessions() {
    const cfg = loadUserConfig()
    const now = Date.now()
    for (const rt of this.runtimes.values()) {
      const c = rt.info.meta.continuation as Continuation | null | undefined
      if (!c) continue
      const info = rt.info
      const prev = info.meta.recoveries as { count: number; at: number } | null | undefined
      // Unexpected ends in a row: a clean stop, or a few quiet minutes, start the count again.
      const recoveries = c.cause === "lost" ? (prev && now - prev.at < CONTINUE_WINDOW_MS ? prev.count : 0) + 1 : 0
      this.patch(rt, { meta: { ...info.meta, continuation: null, recoveries: recoveries ? { count: recoveries, at: now } : null } })
      // A sign-in starts again from arco account login.
      if (info.kind === "login") continue
      const adapter = adapterFor(info.agent)
      // Stopped during its setup command: the agent never started, so it starts as it would have.
      const fresh = c.inSetup && !info.agentSessionId
      const own = typeof (info.meta.prefs as Record<string, unknown> | undefined)?.continueAfterRestart === "boolean"
      const why = info.meta.script
        ? "a script runs once"
        : !sessionPref(info.meta, "continueAfterRestart", cfg)
        ? `continuing after a restart is turned off${own ? " for it" : ""}`
        : info.done
          ? "it was marked done"
          : !existsSync(info.worktreePath)
            ? `${info.worktreePath} no longer exists`
            : !fresh && !adapter.canResume(info)
              ? `arco never learned ${adapter.label}'s conversation id`
              : recoveries > CONTINUE_LIMIT
                ? `arco ended unexpectedly ${CONTINUE_LIMIT} times in a row while it ran`
                : null
      if (why) {
        rt.mirror.write(`\x1b[2m[arco] not continued: ${why}; resume to continue\x1b[0m\r\n`)
        this.setMeta(rt, { notContinued: why })
        this.store.addEvent(info.id, "not_continued", { reason: why, from: c.from, cause: c.cause })
        continue
      }
      const turn = c.from === "working" && !c.attention && info.agent !== "shell" && !fresh
      const asked = c.attention === "permission" || c.attention === "input"
      const note = fresh
        ? "starting it again"
        : info.agent === "shell"
          ? "a new shell in the same folder"
          : turn
            ? "resuming its conversation; its turn was cut short, so arco will ask it to go on"
            : asked
              ? "resuming its conversation; it had asked you something, and the question is gone: tell it how to go on"
              : "resuming its conversation"
      rt.mirror.write(`\x1b[2m[arco] ${note}\x1b[0m\r\n`)
      this.store.addEvent(info.id, "continued", { from: c.from, cause: c.cause, turn })
      if (fresh) {
        const cfg = loadRepoConfig(info.repoPath)
        const own = Boolean(info.meta.ownsWorktree)
        this.launch(rt, { resume: false, setup: own ? cfg.worktree.setup : null, warm: own && !info.meta.warmed ? cfg.worktree.warm : [] })
      } else this.launch(rt, { resume: info.agent !== "shell", setup: null, warm: [] })
      if (turn) void this.continueTurn(rt)
    }
  }

  /** Asks an agent whose turn a restart cut short to go on, once it's back at its prompt. */
  async continueTurn(rt: Runtime) {
    if (!(await this.untilReady(rt))) return
    try {
      await this.inject(rt, CONTINUE_PROMPT, true)
      this.setMeta(rt, { askedAt: Date.now() })
      this.store.addEvent(rt.info.id, "turn_continued", {})
    } catch (e) {
      // A dialog is up (a sign-in, a trust prompt): that's for a person.
      log(`session ${rt.info.id}: not asked to go on: ${(e as Error).message}`)
    }
  }

  /**
   * Until an agent arco just started is at its prompt: it has drawn its screen, then gone quiet (or,
   * for one whose screen keeps redrawing, had a while to load). One queued for its account's slot
   * waits for that first. False when it ends or is stopped, or isn't ready within `ms` of starting.
   */
  async untilReady(rt: Runtime, ms = 60_000): Promise<boolean> {
    let end = Date.now() + ms
    for (;;) {
      if (this.stopping || rt.stopRequested || this.runtimes.get(rt.info.id) !== rt) return false
      const now = Date.now()
      const up = now - rt.spawnedAt
      if (rt.info.status === "queued" && !rt.pty) end = now + ms
      else if (!rt.pty || rt.pty.exited) return false
      else if (rt.phase === "agent" && rt.info.status !== "starting" && ((up > 3000 && now - (rt.info.lastActivityAt ?? 0) > 1500) || up > 12_000)) return true
      if (now > end) return false
      await Bun.sleep(250)
    }
  }

  // ---------------------------------------------------------------- usage limits

  /**
   * The agent hit its plan's usage limit: when that resets, from its records or what it said. With
   * resuming at the reset on for it (its own choice, else [sessions] resumeAtLimitReset), or when
   * asked (arco resume --at-reset), arco asks it to go on then. A reset nothing names stays
   * unknown, and nothing is scheduled.
   */
  onLimit(rt: Runtime, texts: (string | null | undefined)[]) {
    const now = Date.now()
    const usage = rt.info.meta.usage as UsageInfo | null | undefined
    let reset = resetFromLimits(usage?.limits, now)
    for (const t of texts) if (!reset && t) reset = resetFromText(t, now)
    const resumed = rt.info.meta.limitResumedAt
    // Limited again right after arco resumed it: the reset it read was wrong, or the plan is still
    // out. That's for a person now.
    const again = typeof resumed === "number" && now - resumed < LIMIT_RESUME_RETRY_MS
    const wanted = sessionPref(rt.info.meta, "resumeAtLimitReset") || Boolean(rt.info.meta.resumeAtReset)
    const armed = Boolean(reset) && wanted && !again
    this.setMeta(rt, { limitReset: reset, resumeAtReset: armed })
    this.store.addEvent(rt.info.id, "limit", { resetAt: reset?.at ?? null, source: reset?.source ?? null, armed, again })
    this.scheduleLimitResume()
  }

  limitTimer: ReturnType<typeof setTimeout> | null = null

  /** Sets the timer for the next session due to be asked to go on once its limit has reset. */
  scheduleLimitResume() {
    if (this.limitTimer) clearTimeout(this.limitTimer)
    this.limitTimer = null
    if (this.stopping) return
    let next = Infinity
    for (const rt of this.runtimes.values()) {
      const r = rt.info.meta.limitReset as LimitReset | null | undefined
      if (rt.info.meta.resumeAtReset && r) next = Math.min(next, r.at + LIMIT_RESUME_GRACE_MS)
    }
    if (next === Infinity) return
    // At least hourly: a timer runs late after the machine sleeps, and can't wait past ~24 days.
    this.limitTimer = setTimeout(() => this.resumeLimited(), Math.max(1000, Math.min(next - Date.now(), 3_600_000)))
  }

  /** Each session whose limit has reset since it was scheduled is asked to go on, once. */
  resumeLimited() {
    this.limitTimer = null
    const now = Date.now()
    for (const rt of [...this.runtimes.values()]) {
      const r = rt.info.meta.limitReset as LimitReset | null | undefined
      if (!rt.info.meta.resumeAtReset || !r || r.at + LIMIT_RESUME_GRACE_MS > now) continue
      this.setMeta(rt, { resumeAtReset: false })
      const why =
        rt.info.meta.blocker !== "usage limit"
          ? "it is no longer limited"
          : rt.info.status === "stopped" || rt.stopRequested
            ? "it was stopped"
            : rt.info.done
              ? "it was marked done"
              : now - r.at > LIMIT_RESUME_OVERDUE_MS
                ? "the reset was more than a day ago"
                : null
      if (why) this.store.addEvent(rt.info.id, "limit_resume_skipped", { reason: why })
      else void this.resumeAfterLimit(rt).catch((e) => log(`session ${rt.info.id}: resuming after its limit failed: ${(e as Error).message}`))
    }
    this.scheduleLimitResume()
  }

  /** Asks an agent to go on now that its limit has reset, resuming its conversation first if it isn't running. */
  async resumeAfterLimit(rt: Runtime) {
    this.setMeta(rt, { resumeAtReset: false, limitResumedAt: Date.now() })
    this.store.addEvent(rt.info.id, "limit_resumed", {})
    if (!rt.pty || rt.pty.exited) {
      const adapter = adapterFor(rt.info.agent)
      if (!existsSync(rt.info.worktreePath) || !adapter.canResume(rt.info)) {
        throw new ArcoError("not_resumable", `${rt.info.id} can't be resumed: ${existsSync(rt.info.worktreePath) ? `arco never learned ${adapter.label}'s conversation id` : `${rt.info.worktreePath} no longer exists`}.`)
      }
      rt.mirror.write(`\x1b[2m[arco] its usage limit has reset: resuming its conversation\x1b[0m\r\n`)
      this.launch(rt, { resume: true, setup: null, warm: [] })
      if (!(await this.untilReady(rt))) return
    }
    await this.inject(rt, LIMIT_RESUME_PROMPT, true)
    this.setMeta(rt, { askedAt: Date.now() })
  }

  newRuntime(info: SessionInfo, mirror = new Mirror(info.cols, info.rows)): Runtime {
    return {
      info,
      mirror,
      pty: null,
      channels: new Set(),
      replyGate: new ReplyGate(),
      stopRequested: false,
      phase: null,
      resumed: false,
      argvOverride: null,
      idleTimer: null,
      retryTimer: null,
      autoRetries: 0,
      activityDirty: false,
      recordsStatus: false,
      heardFromAgent: false,
      spawnedAt: 0,
      probeTimer: null,
      lastProbeAt: 0,
      turnPrompt: null,
      codexHooks: false,
      codexEndedTurns: [],
      codexAskedTurns: [],
      pendingLaunch: null,
      restart: null,
      delivering: false,
      deliverMissed: false,
    }
  }

  // ---------------------------------------------------------------- agents seen on disk

  async watchTick() {
    if (this.watching || !this.watcher || this.stopping) return
    this.watching = true
    try {
      const byNative = new Map<string, Runtime>()
      for (const rt of this.runtimes.values()) if (rt.info.agentSessionId) byNative.set(`${rt.info.agent}:${rt.info.agentSessionId}`, rt)
      // A conversation switched to another account has a record under both; the one it lives on now
      // (else the latest) is the conversation, the other a copy left behind.
      const latest = new Map<string, Observed>()
      for (const o of await this.watcher.scan(watchRoots(this.store))) {
        const prev = latest.get(o.key)
        const owner = byNative.get(o.key)?.info.accountId
        const better = !prev || (owner ? (o.accountId === owner) > (prev.accountId === owner) || ((o.accountId === owner) === (prev.accountId === owner) && o.lastActivityAt > prev.lastActivityAt) : o.lastActivityAt > prev.lastActivityAt)
        if (better) latest.set(o.key, o)
      }
      const observed = [...latest.values()]
      const seen = new Set<string>()
      for (const o of observed) {
        // agy's records hold no plan limits: the latest `agy usage` reading goes with them, read
        // again once a conversation has moved on since (at most every 10 minutes).
        if (o.agent === "antigravity") {
          if (o.lastActivityAt > this.agyLimits.at) this.refreshAntigravityLimits()
          if (o.usage && this.agyLimits.limits) o.usage = { ...o.usage, limits: this.agyLimits.limits, limitsSource: "reported" }
        }
        const rt = byNative.get(o.key) ?? (o.agent === "codex" ? this.matchCodexRollout(o) : undefined)
        if (rt) {
          this.applyObserved(rt, o)
          continue
        }
        if (!this.watchExternal) continue
        // Its folder is gone (a worktree that was removed, such as a finished review's): nothing
        // of it is left to show or open, so it isn't listed.
        if (!existsSync(o.cwd)) continue
        const id = externalId(o.key)
        seen.add(id)
        await this.upsertExternal(id, o)
      }
      for (const [id, info] of this.external) {
        if (seen.has(id)) continue
        this.external.delete(id)
        this.emit("session.removed", { id })
        if (info.repoPath) {
          void G.git(["update-ref", "-d", `refs/arco/snapshots/${id}`], { cwd: info.repoPath, allowFail: true }).catch(() => {})
          this.scheduleConflictScan(info.repoPath)
        }
      }
    } catch (e) {
      log("watch failed", String((e as Error)?.stack ?? e))
    } finally {
      this.watching = false
    }
  }

  /** Codex picks its own thread id; its rollout appears in the session's worktree right after launch. */
  matchCodexRollout(o: Observed): Runtime | undefined {
    let best: Runtime | undefined
    for (const rt of this.runtimes.values()) {
      const i = rt.info
      if (i.agent !== "codex" || i.agentSessionId || !rt.pty || !samePath(i.worktreePath, o.cwd)) continue
      if (o.startedAt !== null && o.startedAt < i.updatedAt - 120_000 && o.startedAt < i.createdAt - 10_000) continue
      if (!best || i.createdAt > best.info.createdAt) best = rt
    }
    return best
  }

  applyObserved(rt: Runtime, o: Observed) {
    const p: Partial<SessionInfo> = {}
    const meta: Record<string, unknown> = {}
    if (!rt.info.agentSessionId) p.agentSessionId = o.nativeId
    if (usageChanged(rt.info.meta.usage as UsageInfo | undefined, o.usage)) meta.usage = o.usage
    if (!rt.info.meta.transcriptPath && o.source.endsWith(".jsonl")) meta.transcriptPath = o.source
    // Claude's hooks are already exact; Codex's notify only reports turn ends; OpenCode has no hooks.
    const live = rt.pty && !rt.pty.exited && rt.phase === "agent"
    // Hooks (Claude's, agy's) and ACP turns are exact; the records only fill in what they don't say.
    let turnEnded = false
    if (live && adapterFor(rt.info.agent).statusSource !== "hooks" && rt.info.meta.transport !== "acp" && o.status !== "idle") {
      if (!rt.recordsStatus) {
        rt.recordsStatus = true
        meta.statusSource = rt.info.agent === "codex" ? "notify+records" : "records"
      }
      // A turn the records say ended since arco last counted one or gave the agent work, even if the
      // screen made it look idle first (then status alone shows no change).
      const counted = Math.max(Number(rt.info.meta.turnEndedAt ?? 0), Number(rt.info.meta.askedAt ?? 0))
      const ended = o.status === "waiting" && typeof o.turnEndedAt === "number" && o.turnEndedAt > counted
      // Codex's hooks say when turns start and end and when it asks; a turn that failed ends with no
      // hook, and only the records say so.
      if (rt.codexHooks && !(ended && o.turnError)) {
        if (Object.keys(meta).length) p.meta = { ...rt.info.meta, ...meta }
        if (Object.keys(p).length) this.patch(rt, p)
        return
      }
      if (ended && o.turnError?.limit) {
        // It ended on the plan's usage limit: the records say so, whatever the screen shows now.
        rt.heardFromAgent = true
        const blocked = { ...rt.info.meta, ...meta, blocker: "usage limit", blockerFrom: "records", lastError: o.turnError.message }
        this.patch(rt, { ...p, status: "waiting", attention: "input", meta: blocked }, rt.info.meta.blocker === "usage limit" ? undefined : "blocked")
        this.onLimit(rt, [o.turnError.message])
        this.afterTurn(rt)
        return
      }
      if (rt.info.meta.blockerFrom === "records" && (o.status === "working" || ended)) {
        // Working again, or another turn ended without it (another model, or the limit reset): the
        // limit no longer holds.
        Object.assign(meta, { blocker: null, blockerFrom: null, lastError: null })
        p.attention = null
      } else if (rt.info.meta.blocker) {
        if (Object.keys(meta).length) this.patch(rt, { ...p, meta: { ...rt.info.meta, ...meta } })
        return
      }
      rt.heardFromAgent = true
      const status = o.status
      if (status !== rt.info.status && (rt.info.status !== "starting" || ended) && !(rt.info.attention && status === "waiting")) {
        p.status = status
        if (status === "working") p.attention = null
      }
      // Records that say when turns end are exact (a session that hasn't taken a turn yet also reads
      // as waiting); otherwise a turn ended when the records stop showing it working.
      turnEnded = status === "waiting" && (o.turnEndedAt !== undefined ? ended : rt.info.status === "working")
    }
    if (Object.keys(meta).length) p.meta = { ...rt.info.meta, ...meta }
    if (Object.keys(p).length) this.patch(rt, p)
    if (turnEnded && o.turnError && !o.turnError.limit) this.failTurn(rt, o.turnError.type ?? "", o.turnError.message)
    if (turnEnded) this.afterTurn(rt)
  }

  async repoInfo(cwd: string) {
    const hit = this.repoCache.get(cwd)
    if (hit && Date.now() - hit.at < 30_000) return hit
    let v = { at: Date.now(), repoPath: null as string | null, root: null as string | null, branch: null as string | null, baseRef: null as string | null }
    if (existsSync(cwd)) {
      const repoPath = await G.mainRepoRoot(cwd).catch(() => null)
      if (repoPath) {
        const root = await G.worktreeRoot(cwd).catch(() => null)
        const branch = await G.currentBranch(root ?? cwd).catch(() => null)
        v = { ...v, repoPath, root, branch, baseRef: await G.inferBaseRef(root ?? cwd, branch).catch(() => null) }
      }
    }
    this.repoCache.set(cwd, v)
    return v
  }

  async upsertExternal(id: string, o: Observed) {
    const prev = this.external.get(id)
    const repo = await this.repoInfo(o.cwd)
    const hookAttention = (prev?.meta.hookAttention as SessionInfo["attention"]) ?? null
    const status = hookAttention && o.status !== "idle" ? "waiting" : o.status
    const info: SessionInfo = {
      id,
      title: (o.title ?? path.basename(o.cwd)).slice(0, 80),
      kind: "external",
      agent: o.agent,
      accountId: o.accountId,
      repoPath: repo.repoPath,
      worktreePath: repo.root ?? o.cwd,
      branch: repo.repoPath ? (repo.branch ?? o.branch) : null,
      baseRef: repo.baseRef,
      status,
      attention: status === "waiting" ? hookAttention : null,
      done: false,
      agentSessionId: o.nativeId,
      pid: null,
      exitCode: null,
      prompt: null,
      parentId: null,
      createdAt: o.startedAt ?? o.lastActivityAt,
      updatedAt: Date.now(),
      lastActivityAt: o.lastActivityAt,
      attached: 0,
      cols: 120,
      rows: 32,
      meta: { ...(prev?.meta ?? {}), external: true, where: o.where, cwd: o.cwd, statusSource: "records", usage: o.usage, source: o.source },
    }
    const changed =
      !prev ||
      prev.status !== info.status ||
      prev.title !== info.title ||
      prev.branch !== info.branch ||
      prev.lastActivityAt !== info.lastActivityAt ||
      usageChanged(prev.meta.usage as UsageInfo | undefined, o.usage)
    if (!changed) return
    this.external.set(id, info)
    this.emit("session.updated", info)
    if (info.repoPath && (!prev || prev.status !== info.status)) this.scheduleConflictScan(info.repoPath, 4000)
  }

  /** Any session by id: arco's own, or one seen on disk. */
  infoOf(id: string): SessionInfo {
    const ext = this.external.get(id) ?? [...this.external.values()].find((s) => s.id.startsWith(id))
    if (ext) return ext
    return this.view(this.rt(id))
  }

  // ---------------------------------------------------------------- connections

  onConnection(socket: net.Socket) {
    const conn: Conn = { socket, decoder: new FrameDecoder(), channels: new Map(), subscribed: false, client: "unknown" }
    this.conns.add(conn)
    socket.on("data", (chunk: Buffer) => {
      let frames
      try {
        frames = conn.decoder.push(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength))
      } catch (e) {
        log("protocol error", String(e))
        socket.destroy()
        return
      }
      for (const f of frames) {
        if (f.type === FRAME_DATA) this.onInput(conn, f.channel, f.data)
        else if (f.msg.t === "req") void this.onRequest(conn, f.msg)
      }
    })
    const cleanup = () => {
      if (!this.conns.has(conn)) return
      this.conns.delete(conn)
      for (const ch of conn.channels.values()) this.dropChannel(ch)
    }
    socket.on("close", cleanup)
    socket.on("error", cleanup)
  }

  send(conn: Conn, msg: Message) {
    if (!conn.socket.destroyed) conn.socket.write(encodeJson(msg))
  }

  emit(event: string, data: unknown) {
    for (const c of this.conns) if (c.subscribed) this.send(c, { t: "evt", event, data })
  }

  async onRequest(conn: Conn, req: Request) {
    const handler = this.handlers[req.method]
    try {
      if (!handler) throw new ArcoError("unknown_method", `Unknown method ${req.method}`)
      const out = await handler(conn, req.params ?? {})
      if (out && typeof out === "object" && "__after" in (out as any)) {
        const { result, __after } = out as { result: unknown; __after: () => void }
        this.send(conn, { t: "res", id: req.id, ok: true, result })
        __after()
      } else {
        this.send(conn, { t: "res", id: req.id, ok: true, result: out ?? null })
      }
    } catch (e) {
      const err =
        e instanceof ArcoError ? e.toBody() : { reason: (e as any)?.reason ?? "internal_error", message: (e as Error)?.message ?? String(e) }
      if (err.reason === "internal_error") log("handler error", req.method, (e as Error)?.stack ?? String(e))
      this.send(conn, { t: "res", id: req.id, ok: false, error: err })
    }
  }

  onInput(conn: Conn, channelId: number, data: Uint8Array) {
    const ch = conn.channels.get(channelId)
    if (!ch || !ch.interactive) return
    const rt = ch.rt
    if (!rt.pty || rt.pty.exited) return
    if (!rt.pty.answersQueries) {
      const r = rt.replyGate.input(ch.id, data, this.owner(rt)?.id ?? null)
      if (r.typed) this.claim(ch)
      if (r.data.length) rt.pty.write(r.data)
      if (!r.typed) return
      data = r.data
    } else {
      this.claim(ch)
      rt.pty.write(data)
    }
    // Someone is typing: arco won't type a retry into what they're writing.
    if (rt.retryTimer) {
      this.cancelRetry(rt)
      const failed = rt.info.meta.turnFailed as TurnFailure | null | undefined
      if (failed?.retryAt) this.patch(rt, { meta: { ...rt.info.meta, turnFailed: { ...failed, retryAt: null } } })
    }
    this.keysWhilePrompt(rt)
    // A submitted line means the agent is about to work (prompt sent, permission answered).
    if (data.includes(13) && rt.info.status === "waiting" && adapterFor(rt.info.agent).statusSource !== "none") {
      this.patch(rt, { status: "working", attention: null })
    }
  }

  /**
   * Keys typed while a reported permission prompt is up answer the prompt they saw, even if it went
   * before the screen was next read: the screen then says when it's gone.
   */
  keysWhilePrompt(rt: Runtime) {
    if (rt.turnPrompt !== "reported") return
    rt.turnPrompt = "shown"
    this.scheduleProbe(rt)
  }

  // ---------------------------------------------------------------- sessions: state

  view(rt: Runtime): SessionInfo {
    let attached = 0
    for (const ch of rt.channels) if (ch.interactive) attached++
    return { ...rt.info, attached }
  }

  patch(rt: Runtime, p: Partial<SessionInfo>, event?: string) {
    const wasActive = ACTIVE.includes(rt.info.status)
    const before = { status: rt.info.status, attention: rt.info.attention, meta: { blocker: rt.info.meta.blocker } }
    if (p.status === "working" && rt.info.status !== "working") {
      // Working again: a failed turn is behind it, and nothing needs retrying.
      this.cancelRetry(rt)
      const meta = p.meta ?? rt.info.meta
      if (meta.turnFailed) p = { ...p, meta: { ...meta, turnFailed: null } }
      if (rt.info.attention === "error" && p.attention === undefined) p = { ...p, attention: null }
    }
    Object.assign(rt.info, p, { updatedAt: Date.now() })
    this.store.updateSession(rt.info.id, { ...p, updatedAt: rt.info.updatedAt })
    if (event) this.store.addEvent(rt.info.id, event, p)
    this.emit("session.updated", this.view(rt))
    // A slot on this account just freed up.
    if (wasActive && p.status && !ACTIVE.includes(p.status)) this.scheduleDrain()
    if (p.status !== undefined || p.attention !== undefined || p.meta) {
      const kind = noticeKind(before, rt.info)
      if (kind) this.notice(rt, kind)
    }
    if (p.status && p.status !== before.status) this.updateAwake()
  }

  cfg = { at: 0, mtime: -1, value: null as ReturnType<typeof loadUserConfig> | null }
  /**
   * The user's config, read again when config.toml changes (a setting just saved applies at once)
   * or every two seconds at most: changes of state ask for it often.
   */
  config() {
    let mtime = 0
    try {
      mtime = statSync(paths.config).mtimeMs
    } catch {}
    if (!this.cfg.value || mtime !== this.cfg.mtime || Date.now() - this.cfg.at > 2000) this.cfg = { at: Date.now(), mtime, value: loadUserConfig() }
    return this.cfg.value!
  }

  // ---------------------------------------------------------------- telling the user

  notices: Notice[] = []
  noticeTimer: ReturnType<typeof setTimeout> | null = null
  lastNotice = new Map<string, number>()

  /** Something the user waits on happened in a session: tell them shortly, with whatever else happens meanwhile. */
  notice(rt: Runtime, kind: NotifyKind, text?: string) {
    // Sub-agents report to the agent that started them, not to the user.
    if (this.stopping || roleOf(rt.info)) return
    // Snoozed: quiet, unless it needs the user, which ends the snooze (whether or not it notifies).
    const snoozed = typeof rt.info.meta.snoozedUntil === "number" && rt.info.meta.snoozedUntil > Date.now()
    if (snoozed) {
      if (kind !== "approval" && kind !== "input" && kind !== "failed") return
      this.setMeta(rt, { snoozedUntil: null })
      this.store.addEvent(rt.info.id, "unsnoozed", { reason: kind })
    }
    const cfg = this.config()
    if (!sessionPref(rt.info.meta, "notify", cfg)) return
    if (kind === "finished" && !cfg.notify.finished) return
    const now = Date.now()
    for (const ch of rt.channels) if (ch.interactive && now - ch.claimedAt < NOTICE_LOOKING_MS) return
    // The same news: different news of one kind (two PR events) still goes out.
    const key = `${rt.info.id}:${kind}:${text ?? ""}`
    if (now - (this.lastNotice.get(key) ?? 0) < NOTICE_REPEAT_MS) return
    this.lastNotice.set(key, now)
    const n: Notice = {
      id: rt.info.id,
      kind,
      agent: rt.info.agent,
      title: rt.info.title,
      project: path.basename(rt.info.repoPath ?? rt.info.worktreePath),
      text: text ?? noticeText(rt.info, kind),
      at: now,
    }
    // The latest of each kind of news per session; news on a pull request adds up (each says what's new).
    this.notices = [...this.notices.filter((x) => x.id !== n.id || x.kind !== n.kind || (n.kind === "pr" && x.text !== n.text)), n]
    this.store.addEvent(rt.info.id, "notified", { kind })
    if (!this.noticeTimer) this.noticeTimer = setTimeout(() => void this.sendNotices(), NOTICE_GATHER_MS)
  }

  /** Sends what gathered: a desktop notification, and to the phone topic and webhook the user set. */
  async sendNotices(batch = this.notices): Promise<{ desktop: boolean; ntfy: string | null; webhook: string | null }> {
    if (batch === this.notices) {
      this.noticeTimer = null
      this.notices = []
    }
    const sent = { desktop: false, ntfy: null as string | null, webhook: null as string | null }
    if (!batch.length) return sent
    // Worded now, not when it happened: what came with it (when a limit resets) is known by now.
    batch = batch.map((n) => {
      const rt = this.runtimes.get(n.id)
      return rt && n.kind !== "pr" ? { ...n, text: noticeText(rt.info, n.kind) } : n
    })
    const cfg = this.config().notify
    const sum = summarize(batch)
    const urgent = batch.some((n) => n.kind !== "finished")
    // Tests read what would have been shown instead of a desktop notification.
    const record = process.env.ARCO_NOTIFY_LOG
    if (record) {
      appendFileSync(record, JSON.stringify({ ...sum, kinds: batch.map((n) => n.kind), ids: batch.map((n) => n.id) }) + "\n")
      sent.desktop = true
    } else if (cfg.desktop) {
      const c = desktopCommand(process.platform, sum.title, sum.body, (b) => Boolean(Bun.which(b)), notifyIcon())
      if (c) {
        try {
          Bun.spawn(c.argv, { env: { ...process.env, ...c.env }, stdin: "ignore", stdout: "ignore", stderr: "ignore", windowsHide: true })
          sent.desktop = true
        } catch (e) {
          log(`desktop notification: ${(e as Error).message}`)
        }
      }
    }
    const deliver = async (what: "ntfy" | "webhook", url: string, init: RequestInit) => {
      try {
        const r = await fetch(url, { ...init, signal: AbortSignal.timeout(8000) })
        sent[what] = r.ok ? "sent" : `${r.status} ${r.statusText}`
      } catch (e) {
        sent[what] = (e as Error).message
      }
      if (sent[what] !== "sent") log(`${what} notification: ${sent[what]}`)
    }
    const posts: Promise<void>[] = []
    if (cfg.ntfy) {
      const r = ntfyRequest(cfg.ntfy, sum, urgent)
      posts.push(deliver("ntfy", r.url, r.init))
    }
    if (cfg.webhook) posts.push(deliver("webhook", cfg.webhook, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: sum.title, body: sum.body, notices: batch }) }))
    await Promise.all(posts)
    return sent
  }

  // ---------------------------------------------------------------- watching pull requests

  prTimer: ReturnType<typeof setInterval> | null = null
  prPolling = false
  ghLogin: { at: number; login: string | null } | null = null

  /** Looks at each watched session's pull request, and passes on what changed. */
  async watchPrs() {
    if (this.prPolling || this.stopping || !Bun.which("gh")) return
    this.prPolling = true
    try {
      const cfg = this.config()
      for (const rt of [...this.runtimes.values()]) {
        const i = rt.info
        if (i.kind !== "task" || !i.branch || !i.repoPath || roleOf(i) || !existsSync(i.worktreePath)) continue
        if (!sessionPref(i.meta, "watchPr", cfg)) continue
        const pr = i.meta.pr as PrWatch | undefined
        if (pr && !pr.watching) continue
        // Without a PR seen yet, only a branch pushed somewhere can have one.
        if (!pr && !(await G.git(["config", "--get", `branch.${i.branch}.remote`], { cwd: i.worktreePath, allowFail: true })).stdout.trim()) continue
        await this.lookAtPr(rt).catch((e) => log(`session ${i.id}: looking at its pull request: ${(e as Error).message}`))
      }
    } finally {
      this.prPolling = false
    }
  }

  async gh(cwd: string, args: string[]) {
    const p = Bun.spawn(resolveArgv(["gh", ...args]), { cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore", windowsHide: true, env: { ...process.env, GH_PROMPT_DISABLED: "1", NO_COLOR: "1" } })
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
    return { out, err, code }
  }

  /** One look at a session's pull request: news goes to the user, and what the agent should act on to it. */
  async lookAtPr(rt: Runtime): Promise<PrWatch | null> {
    const i = rt.info
    const prev = (i.meta.pr as PrWatch | undefined) ?? null
    const v = await this.gh(i.worktreePath, ["pr", "view", i.branch!, "--json", PR_FIELDS])
    if (v.code !== 0) {
      // No pull request for the branch: nothing to watch, and no failure.
      if (/no (open )?pull requests? found/i.test(v.err)) return prev
      if (!prev) return null
      const failures = prev.failures + 1
      const stop = failures >= PR_MAX_FAILURES
      const next: PrWatch = { ...prev, failures, watching: !stop, note: stop ? `stopped watching: gh failed ${failures} times in a row (${v.err.trim().split("\n").pop()})` : prev.note, at: Date.now() }
      this.setMeta(rt, { pr: next })
      if (stop && prev.snapshot) this.notice(rt, "pr", `PR #${prev.snapshot.number}: ${next.note}`)
      return next
    }
    const view = JSON.parse(v.out)
    if (!this.ghLogin || Date.now() - this.ghLogin.at > 3_600_000) {
      const u = await this.gh(i.worktreePath, ["api", "user", "--jq", ".login"])
      this.ghLogin = { at: Date.now(), login: u.code === 0 ? u.out.trim() || null : null }
    }
    const l = await this.gh(i.worktreePath, ["api", `repos/{owner}/{repo}/pulls/${view.number}/comments`])
    let lines: any[] = []
    try {
      lines = l.code === 0 ? JSON.parse(l.out) : []
    } catch {}
    const r = readPr(view, Array.isArray(lines) ? lines : [], this.ghLogin.login)
    // Another PR on the branch than the one watched: it starts over.
    const base = prev?.snapshot && prev.snapshot.number === r.snap.number ? prev.snapshot : null
    const { news, seen } = prNews(base, r.snap, r.feedback)
    const snapshot: PrSnapshot = { ...r.snap, seen }
    let wakes = base && snapshot.head !== base.head ? 0 : (prev?.wakes ?? 0)
    const wake = news.filter(wakesAgent)
    if (wake.length && wake.every((n) => n.type === "feedback")) wakes++
    let watching = !news.some((n) => n.type === "merged" || n.type === "closed")
    let note: string | null = watching ? null : `stopped watching: the pull request was ${news.some((n) => n.type === "merged") ? "merged" : "closed"}`
    if (wakes > PR_MAX_COMMENT_WAKES) {
      watching = false
      note = `stopped watching: ${PR_MAX_COMMENT_WAKES} wakes for comments in a row without a push`
    }
    const next: PrWatch = { snapshot, watching, wakes, failures: 0, note, at: Date.now() }
    this.setMeta(rt, { pr: next })
    if (!news.length) return next
    this.store.addEvent(i.id, "pr_news", { number: snapshot.number, news: news.map((n) => n.type) })
    this.notice(rt, "pr", prNotice(snapshot, news) + (note && !news.some((n) => n.type === "merged" || n.type === "closed") ? `; ${note}` : ""))
    // Merged: the work landed.
    if (news.some((n) => n.type === "merged") && !rt.info.done) this.patch(rt, { done: true }, "done")
    // News not typed in yet (it was mid-turn) is kept, with this look's added to it.
    const held = typeof rt.info.meta.prPending === "string" && Array.isArray(rt.info.meta.prPendingNews) ? (rt.info.meta.prPendingNews as PrNews[]) : []
    if (watching && (wake.length || held.length)) {
      const all = mergePrNews(held, news)
      if (all.length) {
        this.setMeta(rt, { prPending: prPrompt(snapshot, all), prPendingNews: all })
        void this.deliverPr(rt)
      } else this.setMeta(rt, { prPending: null, prPendingNews: null })
    }
    return next
  }

  /** What goes into the agent next, once it's between turns: news on its pull request, else the queue. */
  async nextUp(rt: Runtime) {
    if (typeof rt.info.meta.prPending === "string") return this.deliverPr(rt)
    return this.deliverQueue(rt)
  }

  /** The next queued message, typed in when the agent waits with nothing it asked the user. */
  async deliverQueue(rt: Runtime) {
    const q = queueOf(rt.info)
    const i = rt.info
    if (rt.delivering) return void (rt.deliverMissed = true)
    if (!q.length || this.stopping || !rt.pty || rt.pty.exited || i.status !== "waiting" || i.attention) return
    const [text, ...rest] = q
    this.setMeta(rt, { queue: rest })
    rt.delivering = true
    try {
      await this.inject(rt, text!, true)
      this.setMeta(rt, { askedAt: Date.now() })
      this.store.addEvent(i.id, "queue_sent", { left: rest.length })
    } catch (e) {
      // A dialog is up: it waits for the next chance.
      this.setMeta(rt, { queue: [text!, ...queueOf(rt.info)] })
      log(`session ${i.id}: queued message not typed: ${(e as Error).message}`)
    } finally {
      this.delivered(rt)
    }
  }

  /**
   * Typing done. What came meanwhile goes in after the turn this started; it's tried again shortly
   * too, in case none started (nextUp does nothing while the agent works).
   */
  delivered(rt: Runtime) {
    rt.delivering = false
    if (!rt.deliverMissed) return
    rt.deliverMissed = false
    setTimeout(() => void this.nextUp(rt), 5000)
  }

  /**
   * Types the news on its pull request into the agent: now if it's waiting, after its turn if it's
   * working, after resuming its conversation if it isn't running. Not into one the user stopped.
   */
  async deliverPr(rt: Runtime) {
    const text = rt.info.meta.prPending
    if (typeof text !== "string" || this.stopping) return
    if (rt.delivering) return void (rt.deliverMissed = true)
    const i = rt.info
    if (i.status === "stopped" || rt.stopRequested || i.done) return this.setMeta(rt, { prPending: null, prPendingNews: null })
    // Mid-turn, or asking the user something: after that.
    if (rt.pty && !rt.pty.exited && (i.status === "working" || i.status === "starting" || i.attention)) return
    if (!rt.pty || rt.pty.exited) {
      const adapter = adapterFor(i.agent)
      if (!existsSync(i.worktreePath) || !adapter.canResume(i)) return
      rt.mirror.write(`\x1b[2m[arco] news on its pull request: resuming its conversation\x1b[0m\r\n`)
      this.launch(rt, { resume: true, setup: null, warm: [] })
      if (!(await this.untilReady(rt))) return
    }
    if (rt.info.meta.prPending !== text) return
    if (rt.delivering) return void (rt.deliverMissed = true)
    const news = rt.info.meta.prPendingNews ?? null
    this.setMeta(rt, { prPending: null, prPendingNews: null })
    rt.delivering = true
    try {
      await this.inject(rt, text, true)
      this.setMeta(rt, { askedAt: Date.now() })
      this.store.addEvent(i.id, "pr_woke", {})
    } catch (e) {
      // A dialog is up: keep it for later, with anything that came meanwhile.
      const since = Array.isArray(rt.info.meta.prPendingNews) ? (rt.info.meta.prPendingNews as PrNews[]) : []
      const all = Array.isArray(news) ? mergePrNews(news as PrNews[], since) : since
      const pr = (rt.info.meta.pr as PrWatch | undefined)?.snapshot
      this.setMeta(rt, all.length && pr ? { prPending: prPrompt(pr, all), prPendingNews: all } : { prPending: text, prPendingNews: news })
      log(`session ${i.id}: pull request news not typed: ${(e as Error).message}`)
    } finally {
      this.delivered(rt)
    }
  }

  // ---------------------------------------------------------------- naming

  /**
   * Its title and branch from a cheap model ([naming] auto), in the background: the branch is
   * renamed only while it has no commits of its own, and never onto one that exists.
   */
  async autoName(rt: Runtime) {
    const cfg = this.config().naming
    const asked = rt.info
    const r = await nameTask(asked.prompt ?? "", { agent: cfg.agent, model: cfg.model, instructions: loadRepoConfig(asked.repoPath).naming?.instructions ?? null, cwd: asked.worktreePath })
    if (!r || !this.runtimes.has(asked.id)) return
    // Renamed by the user while the model was answering: theirs stays.
    const i = rt.info
    const p: Partial<SessionInfo> = {}
    if (i.title === asked.title) p.title = r.title
    if (i.branch && i.branch === asked.branch && i.repoPath && typeof i.meta.startCommit === "string") {
      const head = (await G.git(["rev-parse", "HEAD"], { cwd: i.worktreePath, allowFail: true })).stdout.trim()
      const taken = async (n: string) => (await G.git(["rev-parse", "--verify", "--quiet", `refs/heads/${n}`], { cwd: i.repoPath!, allowFail: true })).code === 0
      let name = r.branch
      if (await taken(name)) name = `${name}-${i.id}`
      const valid = (await G.git(["check-ref-format", "--branch", name], { cwd: i.repoPath, allowFail: true })).code === 0
      if (head === i.meta.startCommit && valid && !(await taken(name))) {
        const mv = await G.git(["branch", "-m", i.branch, name], { cwd: i.worktreePath, allowFail: true })
        if (mv.code === 0) p.branch = name
      }
    }
    if (Object.keys(p).length) this.patch(rt, p, "named")
  }

  // ---------------------------------------------------------------- schedules

  scheduleTimer: ReturnType<typeof setInterval> | null = null
  scheduling = false

  /** When each schedule was first seen and last run, and its last run's session (or pipeline run). */
  scheduleState(): Record<string, { seen: number; last: number | null; started: string | null }> {
    try {
      return JSON.parse(readFileSync(path.join(paths.home, "schedules.json"), "utf8"))
    } catch {
      return {}
    }
  }

  /** The schedules in the repositories of the user's saved projects (or one repository), checked. */
  schedulesIn(repos?: string[]) {
    const roots = repos ?? [...new Set(this.store.listProjects().flatMap((p) => (existsSync(p.path) ? findRepos(p.path).map((r) => r.path) : [])))]
    const out: { repo: string; key: string; def: ScheduleDef; error: string | null }[] = []
    for (const repo of roots) {
      let cfg: ReturnType<typeof loadRepoConfig>
      try {
        cfg = loadRepoConfig(repo)
      } catch (e) {
        out.push({ repo, key: `${repo}::`, def: { name: "?", every: "" }, error: (e as Error).message })
        continue
      }
      const pipelines = [...BUILTIN_PIPELINES.map((p) => p.name), ...Object.keys(cfg.pipelines ?? {})]
      for (const def of Array.isArray(cfg.schedules) ? cfg.schedules : []) {
        out.push({ repo, key: `${path.resolve(repo)}::${def.name}`, def, error: checkSchedule(def, pipelines) })
      }
    }
    return out
  }

  /**
   * Starts each schedule that's due (its time has come since its last run, or since arco first
   * saw it). Skipped, and counted as run, when its previous run is still at work. `now` runs one
   * by name at once.
   */
  async runSchedules(force?: { repo: string; name: string }) {
    if (this.stopping || (this.scheduling && !force)) return []
    this.scheduling = true
    const started: { name: string; repo: string; id: string; kind: "session" | "pipeline" }[] = []
    try {
      const state = this.scheduleState()
      const now = Date.now()
      for (const s of this.schedulesIn(force ? [force.repo] : undefined)) {
        if (force && s.def.name !== force.name) continue
        if (s.error) {
          if (force) throw new ArcoError("invalid_schedule", s.error)
          continue
        }
        const st = state[s.key]
        if (!st && !force) {
          // First seen now: it waits for its first time.
          state[s.key] = { seen: now, last: null, started: null }
          continue
        }
        if (!force && now < dueAfter(parseEvery(s.def.every)!, st!.last ?? st!.seen)) continue
        const prev = st?.started ? this.runtimes.get(st.started) : undefined
        if (!force && prev && !prev.info.done && ACTIVE.includes(prev.info.status)) {
          log(`schedule ${s.def.name} in ${s.repo}: its last run (${prev.info.id}) is still at work; skipped`)
          state[s.key] = { ...st!, last: now }
          continue
        }
        let id: string
        let kind: "session" | "pipeline"
        if (s.def.pipeline) {
          const def = resolvePipeline(s.def.pipeline, loadRepoConfig(s.repo).pipelines ?? {})
          let rid = shortId()
          while (this.runtimes.has(rid)) rid = shortId()
          const run = await this.pipelines.start(def, String(s.def.task), s.repo, rid)
          id = (run as { id: string }).id
          kind = "pipeline"
        } else {
          const info = await this.createSession({
            agent: s.def.agent as AgentKind | undefined,
            model: s.def.model,
            taskType: s.def.type,
            prompt: s.def.prompt,
            title: `${s.def.name} (scheduled)`,
            cwd: s.repo,
            worktree: true,
          } as CreateSessionParams)
          this.setMeta(this.runtimes.get(info.id)!, { schedule: s.def.name })
          id = info.id
          kind = "session"
        }
        state[s.key] = { seen: st?.seen ?? now, last: now, started: kind === "session" ? id : null }
        started.push({ name: s.def.name, repo: s.repo, id, kind })
        log(`schedule ${s.def.name} in ${s.repo}: started ${kind} ${id}`)
      }
      ensureDir(paths.home)
      writeFileSync(path.join(paths.home, "schedules.json"), JSON.stringify(state, null, 2))
    } finally {
      this.scheduling = false
    }
    return started
  }

  // ---------------------------------------------------------------- turn checkpoints

  turnChains = new Map<string, Promise<unknown>>()

  /**
   * Takes the session's next checkpoint (turn 0 when it has none), one at a time per session.
   * The number it got, or null for a session that has none (no repository, a shell).
   */
  checkpoint(rt: Runtime, note?: string): Promise<number | null> {
    const i = rt.info
    if (!i.repoPath || i.kind === "shell" || i.kind === "login" || i.kind === "external") return Promise.resolve(null)
    const next = (this.turnChains.get(i.id) ?? Promise.resolve()).then(async () => {
      if (!existsSync(i.worktreePath) || !this.runtimes.has(i.id)) return null
      const last = rt.info.meta.lastTurn
      const n = typeof last === "number" ? last + 1 : 0
      await recordTurn(i.worktreePath, i.id, n)
      const notes = (rt.info.meta.turnNotes as Record<string, string> | undefined) ?? {}
      this.setMeta(rt, { lastTurn: n, ...(note ? { turnNotes: { ...notes, [n]: note } } : {}) })
      return n
    })
    const settled = next.catch((e) => {
      log(`session ${i.id}: checkpoint: ${(e as Error).message}`)
      return null
    })
    this.turnChains.set(i.id, settled)
    return settled
  }

  // ---------------------------------------------------------------- putting work away

  /** Stops the session's agent, takes its views off it, and removes it (and its worktree, when arco made it). */
  async removeSession(rt: Runtime, opts: { worktree: boolean; deleteBranch: boolean }) {
    rt.stopRequested = true
    rt.pty?.kill(true)
    for (const ch of [...rt.channels]) {
      this.send(ch.conn, { t: "evt", event: "session.exit", data: { id: rt.info.id, channel: ch.id, code: null } })
      this.dropChannel(ch)
    }
    if (opts.worktree && rt.info.meta.ownsWorktree && rt.info.repoPath) {
      await Bun.sleep(300)
      await G.removeWorktree(rt.info.repoPath, rt.info.worktreePath, { deleteBranch: opts.deleteBranch ? rt.info.branch : null })
      await G.git(["update-ref", "-d", `refs/arco/snapshots/${rt.info.id}`], { cwd: rt.info.repoPath, allowFail: true })
    }
    if (rt.info.repoPath) {
      const r = await G.git(["for-each-ref", "--format=%(refname)", `refs/arco/turns/${rt.info.id}/`], { cwd: rt.info.repoPath, allowFail: true })
      for (const ref of r.stdout.split("\n").filter(Boolean)) await G.git(["update-ref", "-d", ref], { cwd: rt.info.repoPath, allowFail: true })
    }
    rt.mirror.dispose()
    this.runtimes.delete(rt.info.id)
    this.store.deleteSession(rt.info.id)
    rmSync(paths.sessionDir(rt.info.id), { recursive: true, force: true })
    this.emit("session.removed", { id: rt.info.id })
  }

  /**
   * What arco clean would remove: worktrees arco made for work that's finished (marked done, its
   * pull request merged or closed, its branch merged, or a review that's over) and not running.
   * Anything with uncommitted or untracked changes stays, and says so. Its branch goes only when
   * merged; otherwise the branch, and every commit on it, stays.
   */
  async cleanPlan(repoPath: string | null) {
    const go: { id: string; title: string; path: string; why: string; bytes: number | null; deleteBranch: boolean }[] = []
    const keep: { id: string; title: string; path: string; why: string }[] = []
    for (const rt of this.runtimes.values()) {
      const i = rt.info
      if (!["task", "shell", "review"].includes(i.kind) || !i.meta.ownsWorktree || !i.repoPath || !existsSync(i.worktreePath)) continue
      if (repoPath && !samePath(i.repoPath, repoPath)) continue
      if ((rt.pty && !rt.pty.exited) || i.status === "queued") continue
      const prState = (i.meta.pr as PrWatch | undefined)?.snapshot?.state
      const merged = i.branch && i.baseRef ? await this.branchLanded(i) : false
      const why = i.done
        ? "marked done"
        : prState === "MERGED"
          ? "its pull request was merged"
          : prState === "CLOSED"
            ? "its pull request was closed"
            : merged
              ? "its branch was merged"
              : i.kind === "review"
                ? "a review that's over"
                : null
      if (!why) continue
      const dirty = (await G.git(["status", "--porcelain"], { cwd: i.worktreePath, allowFail: true })).stdout.split("\n").filter(Boolean)
      if (dirty.length) {
        keep.push({ id: i.id, title: i.title, path: i.worktreePath, why: `${dirty.length} ${dirty.length === 1 ? "file has" : "files have"} uncommitted changes` })
        continue
      }
      go.push({ id: i.id, title: i.title, path: i.worktreePath, why, bytes: dirSize(i.worktreePath), deleteBranch: merged && i.kind !== "review" })
    }
    return { go, keep }
  }

  /** The session's branch made commits, and every one of them is in its base. */
  async branchLanded(i: SessionInfo): Promise<boolean> {
    const cwd = i.repoPath!
    // Where it started: recorded when the worktree was made, else the oldest entry of the branch's reflog.
    let start = typeof i.meta.startCommit === "string" ? i.meta.startCommit : null
    if (!start) start = (await G.git(["reflog", "show", "--format=%H", i.branch!], { cwd, allowFail: true })).stdout.trim().split("\n").pop() || null
    if (!start) return false
    const made = await G.git(["rev-list", "--count", `${start}..${i.branch}`], { cwd, allowFail: true })
    const ahead = await G.git(["rev-list", "--count", `${i.baseRef}..${i.branch}`], { cwd, allowFail: true })
    if (made.code !== 0 || ahead.code !== 0) return false
    // A branch that never did anything hasn't landed.
    return Number(made.stdout.trim()) > 0 && ahead.stdout.trim() === "0"
  }

  /** Snoozes that have run out end; the session comes back into sight. */
  wakeSnoozed() {
    const now = Date.now()
    for (const rt of this.runtimes.values()) {
      const until = rt.info.meta.snoozedUntil
      if (typeof until === "number" && until <= now) {
        this.setMeta(rt, { snoozedUntil: null })
        this.store.addEvent(rt.info.id, "unsnoozed", { reason: "time" })
      }
    }
  }

  // ---------------------------------------------------------------- keeping the computer awake

  awake: { hold: AwakeHold | null; release: ReturnType<typeof setTimeout> | null; error: string | null; failedAt: number } = { hold: null, release: null, error: null, failedAt: 0 }

  /** Holds the computer awake while any agent is at work, and lets go a while after the last one stops. */
  updateAwake() {
    if (this.stopping) return
    const a = this.awake
    const want = this.config().power.keepAwake !== false && [...this.runtimes.values()].some((r) => ACTIVE.includes(r.info.status) && r.pty && !r.pty.exited)
    if (want) {
      if (a.release) clearTimeout(a.release)
      a.release = null
      // One that failed waits a while before it's tried again.
      if (a.hold || Date.now() - a.failedAt < 10 * 60_000) return
      a.hold = holdAwake({
        has: (b) => Boolean(Bun.which(b)),
        onError: (m) => {
          a.error = m
          a.hold = null
          a.failedAt = Date.now()
          log(`keep awake: ${m}`)
        },
      })
      if (a.hold) {
        a.error = null
        log(`keeping the computer awake while agents work (${a.hold.how})`)
      }
    } else if (a.hold && !a.release) {
      a.release = setTimeout(() => {
        a.release = null
        a.hold?.release()
        a.hold = null
        log("no agent at work: the computer may sleep again")
      }, AWAKE_GRACE_MS)
    }
  }

  setMeta(rt: Runtime, meta: Record<string, unknown>) {
    this.patch(rt, { meta: { ...rt.info.meta, ...meta } })
  }

  persistActivity() {
    for (const rt of this.runtimes.values()) {
      if (rt.activityDirty) {
        rt.activityDirty = false
        this.store.updateSession(rt.info.id, { lastActivityAt: rt.info.lastActivityAt })
      }
    }
  }

  rt(id: string): Runtime {
    const rt = this.runtimes.get(id) ?? [...this.runtimes.values()].find((r) => r.info.id.startsWith(id))
    if (!rt) {
      const ext = this.external.get(id) ?? [...this.external.values()].find((s) => s.id.startsWith(id))
      if (ext) {
        const where = ext.meta.where ? ` (running in ${ext.meta.where})` : ""
        throw new ArcoError(
          "external_session",
          `arco didn't start ${ext.id}${where}, so its terminal lives elsewhere. arco shows its status, changes and conflicts; adopt it to continue the conversation in arco.`,
          `arco adopt ${ext.id}`,
        )
      }
      throw new ArcoError("not_found", `No session ${id}.`, "arco ls")
    }
    return rt
  }

  // ---------------------------------------------------------------- per-account queue

  limitFor(rt: Runtime): number {
    const { accountId, kind, agent } = rt.info
    if (!accountId || kind === "login" || agent === "shell") return 0
    const q = loadUserConfig().queue
    return Math.max(0, Number(q.accounts?.[accountId] ?? q.perAccount ?? 0) || 0)
  }

  /** Agents at work on this account, not counting `except` (the one deciding whether to start). */
  activeOn(accountId: string | null, except: Runtime): number {
    let n = 0
    for (const rt of this.runtimes.values()) if (rt !== except && rt.info.accountId === accountId && ACTIVE.includes(rt.info.status)) n++
    return n
  }

  /** Start the agent now, or queue it while its account already has its limit of agents at work. */
  launch(rt: Runtime, how: Launch) {
    const limit = this.limitFor(rt)
    if (limit > 0 && this.activeOn(rt.info.accountId, rt) >= limit) {
      rt.pendingLaunch = how
      if (rt.info.status !== "queued") {
        rt.mirror.write(`\x1b[2m[arco] queued: ${rt.info.accountId} already has ${limit} agent${limit > 1 ? "s" : ""} at work\x1b[0m\r\n`)
        this.patch(rt, { status: "queued", meta: { ...rt.info.meta, queuedAt: Date.now() } }, "queued")
      }
      return
    }
    rt.pendingLaunch = null
    if (how.warm?.length && rt.info.repoPath) {
      if (rt.info.status === "queued") this.patch(rt, { status: "starting" })
      rt.phase = "setup"
      rt.mirror.write(`[2m[arco] warming ${how.warm.join(", ")} from the main checkout…[0m
`)
      void warmWorktree(rt.info.repoPath, rt.info.worktreePath, how.warm)
        .catch((e) => [{ entry: how.warm!.join(","), status: "failed" as const, method: null, ms: 0, note: String((e as Error)?.message ?? e) }])
        .then((results) => {
          for (const r of results) {
            const what = r.status === "copied" ? `copied in ${(r.ms / 1000).toFixed(1)}s, ${r.method}` : `${r.status}: ${r.note}`
            rt.mirror.write(`[2m[arco] ${r.entry}: ${what}[0m
`)
          }
          this.setMeta(rt, { warmed: results })
          if (rt.stopRequested || !this.runtimes.has(rt.info.id)) return
          this.launch(rt, { ...how, warm: [] })
        })
      return
    }
    if (how.setup) {
      if (rt.info.status === "queued") this.patch(rt, { status: "starting" })
      this.runSetup(rt, how.setup)
    } else this.spawnAgent(rt, how.resume)
  }

  drainTimer: ReturnType<typeof setTimeout> | null = null
  scheduleDrain() {
    if (this.drainTimer || this.stopping) return
    this.drainTimer = setTimeout(() => this.drainQueue(), 50)
  }

  drainQueue() {
    this.drainTimer = null
    const queued = [...this.runtimes.values()]
      .filter((r) => r.info.status === "queued" && r.pendingLaunch)
      .sort((a, b) => Number(a.info.meta.queuedAt ?? a.info.createdAt) - Number(b.info.meta.queuedAt ?? b.info.createdAt))
    for (const rt of queued) this.launch(rt, rt.pendingLaunch!)
  }

  // ---- projects

  repoScans = new Map<string, { at: number; repos: ProjectRepo[] }>()

  /** A project with whether its folder is still there and the repositories in it (rescanned at most every 15 s). */
  projectView(p: ProjectInfo): ProjectView {
    const exists = existsSync(p.path)
    let scan = this.repoScans.get(p.path)
    if (exists && (!scan || Date.now() - scan.at > 15_000)) this.repoScans.set(p.path, (scan = { at: Date.now(), repos: findRepos(p.path) }))
    return { ...p, exists, repos: exists ? scan!.repos : [] }
  }

  /** A project by id or name (names compare without case). */
  findProject(ref: unknown): ProjectInfo {
    const r = String(ref ?? "").trim()
    const all = this.store.listProjects()
    const p = all.find((x) => x.id === r) ?? all.find((x) => x.name.toLowerCase() === r.toLowerCase())
    if (!p) throw new ArcoError("not_found", r ? `No project ${r}.` : "Which project? Pass its name or id.", "arco project ls")
    return p
  }

  async loadGatewayKeys() {
    for (const a of this.store.listAccounts()) {
      if (!a.gateway) continue
      const k = await loadGatewayKey(a)
      if (k) this.gatewayKeys.set(a.id, k.key)
    }
  }

  /** A gateway account runs nothing without its key: say how to give it, before anything starts. */
  needKey(a: AccountInfo | null) {
    if (a?.gateway && !this.gatewayKeys.has(a.id)) {
      throw new ArcoError("no_key", `${a.id} runs through ${GATEWAYS[a.gateway].label} and has no key yet.`, `arco account key ${a.id}`)
    }
  }

  statusOf(a: AccountInfo, refresh: boolean): Promise<AccountStatus> {
    const hit = this.accountStatuses.get(a.id)
    if (hit && !refresh && Date.now() - hit.at < 120_000) return hit.value
    const value = accountStatus(a)
    this.accountStatuses.set(a.id, { at: Date.now(), value })
    return value
  }

  /** Agents running on each account; a sign-in in progress isn't one. */
  busyByAccount(): Map<string, number> {
    const m = new Map<string, number>()
    for (const rt of this.runtimes.values()) {
      if (rt.info.kind === "login") continue
      if (rt.info.accountId && LIVE_STATUSES.includes(rt.info.status)) m.set(rt.info.accountId, (m.get(rt.info.accountId) ?? 0) + 1)
    }
    return m
  }

  /** A sign-in or sign-out still running for each account: its session id. */
  signingIn(): Map<string, string> {
    const m = new Map<string, string>()
    for (const rt of this.runtimes.values()) {
      if (rt.info.kind === "login" && rt.info.accountId && rt.pty && !rt.pty.exited) m.set(rt.info.accountId, rt.info.id)
    }
    return m
  }

  // ---------------------------------------------------------------- sessions: processes

  async createSession(p: CreateSessionParams, opts: { argv?: string[]; meta?: Record<string, unknown> } = {}): Promise<SessionInfo> {
    if (p.taskType !== undefined && !isTaskType(p.taskType)) {
      throw new ArcoError("invalid_arguments", `Unknown task type ${p.taskType}; one of ${TASK_TYPES.map((t) => t.id).join(", ")}.`)
    }
    // The task type's profile fills in what wasn't chosen explicitly.
    const task = resolveTask(p.taskType ?? null, { agent: p.agent, account: p.accountId, model: p.model, effort: p.effort })
    const agent = task.agent
    const adapter = adapterFor(agent)
    const cwd = path.resolve(p.cwd)
    if (!existsSync(cwd)) throw new ArcoError("not_found", `Directory ${cwd} does not exist.`)
    const repoRoot = await G.mainRepoRoot(cwd)
    const wantWorktree = p.worktree ?? (repoRoot !== null && agent !== "shell")
    if (wantWorktree && !repoRoot) throw new ArcoError("not_a_repo", `${cwd} is not inside a git repository, so arco can't create a worktree.`, "git init")

    const account = resolveAccount(this.store, agent, task.account ?? null, this.busyByAccount())
    if (p.kind !== "login") this.needKey(account)
    let id = shortId()
    while (this.runtimes.has(id)) id = shortId()
    const title = (p.title || p.prompt?.split("\n")[0] || `${adapter.label} session`).slice(0, 80)
    const cols = p.cols ?? 120
    const rows = p.rows ?? 32

    let worktreePath = (await G.worktreeRoot(cwd)) ?? cwd
    let branch = repoRoot ? await G.currentBranch(worktreePath) : null
    let baseRef: string | null = p.baseRef ?? null
    // Agents without hooks run over ACP unless asked otherwise: that's where exact status comes from.
    const acp = p.transport === "acp" || (p.transport === undefined && adapter.defaultTransport === "acp")
    if (acp && agent === "shell") throw new ArcoError("invalid_arguments", "A shell has no ACP mode.")
    const meta: Record<string, unknown> = { statusSource: acp ? "hooks" : adapter.statusSource }
    if (acp) Object.assign(meta, { transport: "acp", approve: p.approve === "auto" ? "auto" : "ask" })
    if (task.model) meta.model = task.model
    if (task.effort) meta.effort = task.effort
    if (p.taskType) meta.taskType = p.taskType
    if (p.pipeline) meta.pipeline = p.pipeline
    if (opts.meta) Object.assign(meta, opts.meta)
    const repoCfg = loadRepoConfig(repoRoot)
    if (wantWorktree && repoRoot) {
      const location = repoCfg.worktree.location ?? loadUserConfig().worktree.location
      const wt = await G.createWorktree({ repoRoot, slug: G.slugify(title), sessionId: id, baseRef: p.baseRef, location })
      worktreePath = wt.path
      branch = wt.branch
      baseRef = wt.baseRef
      meta.ownsWorktree = true
      // Where its branch started: what it made is what came after (arco clean's "merged").
      meta.startCommit = (await G.git(["rev-parse", "HEAD"], { cwd: wt.path, allowFail: true })).stdout.trim() || null
      meta.copied = G.copyIntoWorktree(repoRoot, wt.path, repoCfg.worktree.copy)
    } else if (repoRoot && !baseRef) {
      baseRef = branch
    }

    const now = Date.now()
    const info: SessionInfo = {
      id,
      title,
      kind: p.kind ?? (agent === "shell" ? "shell" : "task"),
      agent,
      accountId: account?.id ?? null,
      repoPath: repoRoot,
      worktreePath,
      branch,
      baseRef,
      status: "starting",
      attention: null,
      done: false,
      agentSessionId: p.resumeAgentSessionId ?? null,
      pid: null,
      exitCode: null,
      prompt: p.resumeAgentSessionId ? null : (p.prompt ?? null),
      parentId: p.parentId ?? null,
      createdAt: now,
      updatedAt: now,
      lastActivityAt: null,
      attached: 0,
      cols,
      rows,
      meta,
    }
    this.store.insertSession(info)
    this.store.addEvent(id, "created", { agent, accountId: info.accountId, worktreePath, branch })
    const rt = this.newRuntime(info)
    rt.argvOverride = opts.argv ?? null
    this.runtimes.set(id, rt)
    this.emit("session.updated", this.view(rt))

    this.launch(rt, {
      resume: Boolean(p.resumeAgentSessionId),
      setup: wantWorktree ? repoCfg.worktree.setup : null,
      warm: wantWorktree ? (repoCfg.worktree.warm ?? []) : [],
    })
    // Named by a cheap model, when the user asked for that, and it was given a task but no title.
    if (this.config().naming.auto && info.kind === "task" && p.prompt && !p.title && info.meta.ownsWorktree && agent !== "shell") void this.autoName(rt)
    return this.view(rt)
  }

  runSetup(rt: Runtime, command: string) {
    rt.phase = "setup"
    rt.mirror.write(`\x1b[2m[arco] setup: ${command}\x1b[0m\r\n`)
    const argv = process.platform === "win32" ? ["cmd.exe", "/d", "/c", command] : ["/bin/sh", "-lc", command]
    this.startPty(rt, argv, {})
    this.setMeta(rt, { phase: "setup" })
  }

  spawnAgent(rt: Runtime, resume: boolean) {
    const info = rt.info
    const adapter = adapterFor(info.agent)
    const account = info.accountId ? this.store.getAccount(info.accountId) : null
    const sessionDir = ensureDir(paths.sessionDir(info.id))
    const acp = info.meta.transport === "acp"
    // Over ACP the agent picks the session id and reports it when the session starts.
    const assignId = !resume && !rt.argvOverride && !acp && adapter.preassignsId ? newAgentSessionId(info.agent) : null
    let argv: string[]
    let env: Record<string, string> = {}
    let notes: string[] = []
    if (rt.argvOverride) argv = rt.argvOverride
    else if (acp) {
      const command = loadUserConfig().acp?.commands?.[info.agent] ?? DEFAULT_ACP_COMMANDS[info.agent]
      if (!command?.length) {
        this.patch(rt, { status: "failed", meta: { ...info.meta, error: `No ACP command for ${info.agent}; set [acp.commands] in config.toml.` } }, "spawn_failed")
        return
      }
      const model = typeof info.meta.model === "string" ? info.meta.model : null
      const mcp = this.mcpFor(info)
      argv = [
        ...selfCommand(),
        "acp-bridge",
        "--approve",
        info.meta.approve === "auto" ? "auto" : "ask",
        ...(model ? ["--model", model] : []),
        ...(mcp ? ["--mcp", JSON.stringify({ command: mcp.argv[0], args: mcp.argv.slice(1), env: mcp.env })] : []),
        ...(roleOf(info) === "research" ? ["--deny-edits"] : []),
        ...(resume && info.agentSessionId ? ["--resume", info.agentSessionId] : []),
        ...(!resume && info.prompt ? ["--prompt", info.prompt] : []),
        "--",
        ...command,
      ]
    } else {
      const spec = adapter.launch({
        sessionId: info.id,
        sessionDir,
        cwd: info.worktreePath,
        prompt: info.prompt,
        resumeId: resume ? info.agentSessionId : null,
        newAgentSessionId: assignId,
        account,
        selfArgv: selfCommand(),
        model: typeof info.meta.model === "string" ? info.meta.model : null,
        effort: typeof info.meta.effort === "string" ? info.meta.effort : null,
        repoPath: info.repoPath,
        role: roleOf(info),
        mcp: this.mcpFor(info),
      })
      for (const f of spec.files) {
        mkdirSync(path.dirname(f.path), { recursive: true })
        writeFileSync(f.path, f.content)
      }
      argv = spec.argv
      env = spec.env
      notes = spec.notes ?? []
    }
    rt.phase = "agent"
    rt.stopRequested = false
    rt.resumed = resume
    rt.heardFromAgent = false
    rt.codexHooks = false
    rt.spawnedAt = Date.now()
    let viaGateway: Record<string, string> = {}
    if (account?.gateway && !rt.argvOverride) {
      const key = this.gatewayKeys.get(account.id)
      if (!key) {
        const error = `${account.id} runs through ${GATEWAYS[account.gateway].label} and has no key: arco account key ${account.id}`
        this.patch(rt, { status: "failed", meta: { ...info.meta, error } }, "spawn_failed")
        return
      }
      if (acp && account.provider === "codex") {
        this.patch(rt, { status: "failed", meta: { ...info.meta, error: "A Codex gateway account runs in Codex's terminal UI, not over ACP." } }, "spawn_failed")
        return
      }
      viaGateway = gatewayEnv(account, key)
    }
    for (const n of notes) rt.mirror.write(`\x1b[2m[arco] ${n}\x1b[0m\r\n`)
    const ok = this.startPty(rt, argv, { ...accountEnv(account), ...viaGateway, ...env })
    // Turn 0: the files as the agent found them.
    if (ok && typeof rt.info.meta.lastTurn !== "number") void this.checkpoint(rt)
    // Resumed with messages queued while it was stopped: the next goes in once it's ready.
    if (ok && resume && queueOf(info).length) {
      void this.untilReady(rt).then((ready) => {
        if (ready) void this.nextUp(rt)
      })
    }
    if (ok) {
      const p: Partial<SessionInfo> = { status: "starting", attention: null, exitCode: null, meta: { ...info.meta, phase: null, notContinued: null } }
      if (assignId) p.agentSessionId = assignId
      this.patch(rt, p, resume ? "resumed" : "started")
    }
  }

  startPty(rt: Runtime, argv: string[], env: Record<string, string>): boolean {
    let resolved: string[]
    try {
      resolved = resolveArgv(argv)
    } catch (e) {
      rt.mirror.write(`\r\n\x1b[31m[arco] ${(e as Error).message}\x1b[0m\r\n`)
      this.patch(rt, { status: "failed", meta: { ...rt.info.meta, error: (e as Error).message } }, "spawn_failed")
      return false
    }
    const info = rt.info
    let pty: PtyProcess
    try {
      pty = rt.pty = new PtyProcess(rt.mirror, {
        argv: resolved,
        cwd: info.worktreePath,
        env: { ...env, ARCO_SESSION_ID: info.id, ARCO_SOCKET: socketPath(), ARCO_HOME: paths.home },
        cols: info.cols,
        rows: info.rows,
        logFile: path.join(ensureDir(paths.sessionDir(info.id)), "output.log"),
        colors: () => this.colors,
        onData: (d) => this.onOutput(rt, d),
        onExit: (code) => this.onExit(rt, code),
      })
    } catch (e) {
      rt.mirror.write(`\r\n\x1b[31m[arco] could not start ${resolved[0]}: ${(e as Error).message}\x1b[0m\r\n`)
      this.patch(rt, { status: "failed" }, "spawn_failed")
      return false
    }
    pty.started.then(
      (pid) => {
        if (rt.pty === pty) this.patch(rt, { pid })
        log(`session ${info.id}: started pid ${pid}: ${resolved.join(" ")}`)
      },
      (e) => log(`session ${info.id}: could not start ${resolved.join(" ")}: ${(e as Error).message}`),
    )
    return true
  }

  onOutput(rt: Runtime, data: Uint8Array) {
    if (rt.pty && !rt.pty.answersQueries) rt.replyGate.noteOutput(data)
    for (const ch of rt.channels) {
      if (ch.pending) ch.pending.push(data)
      else if (!ch.conn.socket.destroyed) ch.conn.socket.write(encodeData(ch.id, data))
    }
    rt.info.lastActivityAt = Date.now()
    rt.activityDirty = true
    if (rt.phase !== "agent") return

    const source = rt.info.meta.transport === "acp" ? "hooks" : adapterFor(rt.info.agent).statusSource
    this.scheduleProbe(rt)
    if (rt.info.status === "starting") {
      // First sign of life. Agents with hooks say when they start working, so they stay "starting"
      // until they do (a dialog may be up first); a fallback covers hooks that never arrive.
      if (source === "none") this.patch(rt, { status: "waiting" })
      else if (source === "notify") this.patch(rt, { status: rt.info.prompt && !rt.resumed ? "working" : "waiting" })
      else if (source === "hooks" && rt.resumed) this.patch(rt, { status: "waiting" })
      else if (source === "hooks" && !rt.idleTimer) {
        rt.idleTimer = setTimeout(() => {
          rt.idleTimer = null
          if (rt.info.status === "starting" && !rt.heardFromAgent && rt.pty) this.patch(rt, { status: rt.info.prompt ? "working" : "waiting" })
        }, 30_000)
      }
    }
    if (source === "activity" && !rt.recordsStatus) {
      if (rt.info.status !== "working") this.patch(rt, { status: "working" })
      if (rt.idleTimer) clearTimeout(rt.idleTimer)
      rt.idleTimer = setTimeout(() => {
        if (rt.info.status === "working" && rt.pty && !rt.pty.exited) this.patch(rt, { status: "waiting" })
      }, 2500)
    }
  }

  scheduleProbe(rt: Runtime) {
    if (rt.probeTimer || rt.phase !== "agent") return
    const turn = rt.turnPrompt || (rt.info.status === "working" && TURN_PROMPTS.some((p) => p.agent === rt.info.agent && !p.reported))
    if (rt.heardFromAgent && !rt.info.meta.blocker && !turn) return
    if (Date.now() - rt.spawnedAt > 180_000 && !rt.info.meta.blocker && !turn) return
    const wait = Math.max(400, 900 - (Date.now() - rt.lastProbeAt))
    rt.probeTimer = setTimeout(() => {
      rt.probeTimer = null
      rt.lastProbeAt = Date.now()
      void this.probeScreen(rt).catch(() => {})
    }, wait)
  }

  async probeScreen(rt: Runtime) {
    if (!rt.pty || rt.pty.exited) return
    await rt.mirror.snapshot(0)
    const text = rt.mirror.screenText()
    const hit = BLOCKERS.find((b) => (b.agent === "*" || b.agent === rt.info.agent) && b.re.test(text))
    const current = rt.info.meta.blocker as string | null | undefined
    if (hit && current !== hit.what) {
      this.patch(rt, { status: "waiting", attention: "input", meta: { ...rt.info.meta, blocker: hit.what } }, "blocked")
      if (hit.what === "usage limit") this.onLimit(rt, [text])
    } else if (!hit && current && !rt.info.meta.blockerFrom) {
      // A blocker the agent's records or hooks reported isn't the screen's to lift.
      const status = rt.heardFromAgent ? rt.info.status : rt.info.prompt && !rt.resumed ? "working" : "waiting"
      this.patch(rt, { status, attention: null, meta: { ...rt.info.meta, blocker: null } }, "unblocked")
    }
    const turn = TURN_PROMPTS.find((p) => p.agent === rt.info.agent)
    // Mid-turn: the agent has reported in, or it's working on the prompt it started with (Codex
    // with neither hooks nor records says nothing until its first turn ends).
    if (!turn || (!rt.heardFromAgent && rt.info.status !== "working")) return
    const asking = turn.re.test(text)
    // Codex's hooks, once they report, raise its prompts; the screen only says when one is gone (else
    // a report arriving after a quick answer would bring back a prompt that's no longer there).
    const hookRaises = rt.info.agent === "codex" && rt.codexHooks
    if (asking && rt.turnPrompt === "reported") rt.turnPrompt = "shown"
    else if (asking && !rt.turnPrompt && rt.info.status === "working" && !hookRaises) {
      rt.turnPrompt = "shown"
      this.patch(rt, { status: "waiting", attention: "permission" }, "permission")
    } else if (!asking && rt.turnPrompt === "shown") {
      rt.turnPrompt = null
      if (rt.info.attention === "permission") this.patch(rt, { status: "working", attention: null }, "answered")
    }
  }

  onExit(rt: Runtime, code: number) {
    rt.pty = null
    this.cancelRetry(rt)
    if (rt.probeTimer) clearTimeout(rt.probeTimer)
    rt.probeTimer = null
    if (rt.idleTimer) clearTimeout(rt.idleTimer)
    if (rt.restart) {
      // Stopped to start again (a switch): attached views stay, and nothing has ended.
      const again = rt.restart
      rt.restart = null
      this.patch(rt, { pid: null })
      log(`session ${rt.info.id}: exited ${code} to restart`)
      again()
      return
    }
    if (rt.info.kind === "login" && rt.info.accountId) this.accountStatuses.delete(rt.info.accountId)
    if (rt.info.agent === "grok") this.releaseGrokSetup()
    if (rt.phase === "setup") {
      if (code === 0 && !rt.stopRequested) {
        rt.mirror.write(`\x1b[2m[arco] setup finished\x1b[0m\r\n`)
        this.spawnAgent(rt, false)
        return
      }
      rt.mirror.write(`\r\n\x1b[31m[arco] setup exited with ${code}\x1b[0m\r\n`)
    }
    // A daemon shutdown is not the user stopping this session: keep it resumable as "detached".
    const status = this.stopping ? "detached" : rt.stopRequested ? "stopped" : code === 0 ? "exited" : "failed"
    rt.mirror.write(`\r\n\x1b[0m\x1b[2m[arco] process exited (${code})\x1b[0m\r\n`)
    this.patch(rt, { status, exitCode: code, pid: null, attention: null }, "exited")
    for (const ch of rt.channels) this.send(ch.conn, { t: "evt", event: "session.exit", data: { id: rt.info.id, channel: ch.id, code, daemonStopping: this.stopping } })
    log(`session ${rt.info.id}: exited ${code}`)
    if (rt.info.kind === "review") this.checkReview(rt)
    if (!this.stopping) this.pipelines.onExit(rt.info.id, status)
  }

  // ---------------------------------------------------------------- attach + size policy

  owner(rt: Runtime): Channel | null {
    let best: Channel | null = null
    for (const ch of rt.channels) if (ch.interactive && ch.claimedAt > 0 && (!best || ch.claimedAt > best.claimedAt)) best = ch
    return best
  }

  applySize(rt: Runtime) {
    const o = this.owner(rt)
    if (!o) return
    const cols = Math.max(2, Math.min(1000, Math.floor(o.cols)))
    const rows = Math.max(2, Math.min(500, Math.floor(o.rows)))
    if (cols === rt.info.cols && rows === rt.info.rows) return
    rt.mirror.resize(cols, rows)
    rt.pty?.resize(cols, rows)
    this.patch(rt, { cols, rows })
  }

  claim(ch: Channel) {
    const before = this.owner(ch.rt)
    ch.claimedAt = Date.now()
    if (before !== ch) this.applySize(ch.rt)
  }

  dropChannel(ch: Channel) {
    ch.conn.channels.delete(ch.id)
    const rt = ch.rt
    const wasOwner = this.owner(rt) === ch
    rt.channels.delete(ch)
    rt.replyGate.drop(ch.id)
    if (wasOwner) this.applySize(rt)
    this.emit("session.updated", this.view(rt))
  }

  // ---------------------------------------------------------------- hooks from agents

  /** A hook from an agent arco did not start (installed globally with `arco hooks install`). */
  onExternalHook(p: { agent: string; event: string; payload: any }) {
    const pl = p.payload ?? {}
    const native = pl.session_id ?? pl.sessionID
    if (!native) return
    const id = externalId(`${p.agent}:${native}`)
    const ext = this.external.get(id)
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
      setTimeout(() => void this.watchTick(), 300)
      return
    }
    const meta = { ...ext.meta, hookAttention: attention, where: p.payload?.__where ?? ext.meta.where }
    const next = { ...ext, status: status ?? ext.status, attention, meta, updatedAt: Date.now() }
    this.external.set(id, next)
    this.emit("session.updated", next)
  }

  onHook(p: { sessionId?: string; agent: string; event: string; payload: any }) {
    if (!p.sessionId) return this.onExternalHook(p)
    const rt = this.runtimes.get(p.sessionId)
    if (!rt) return
    const pl = p.payload ?? {}
    this.store.addEvent(rt.info.id, `hook:${p.agent}:${p.event}`, summarizePayload(pl))
    rt.heardFromAgent = true
    // Hearing from the agent means a dialog the screen showed is gone; a limit the agent itself
    // reported holds until it takes a new prompt.
    if (rt.info.meta.blocker && (!rt.info.meta.blockerFrom || p.event === "UserPromptSubmit")) this.setMeta(rt, { blocker: null, blockerFrom: null, lastError: null })
    if (p.event === "SessionStart") this.rescanSoon()
    if (p.agent === "codex" && p.event !== "notify") {
      rt.codexHooks = true
      rt.recordsStatus = true
      if (rt.info.meta.statusSource !== "hooks") this.setMeta(rt, { statusSource: "hooks" })
      const turn = typeof pl.turn_id === "string" && pl.turn_id ? pl.turn_id : null
      // News of a turn already over (they run in the background and can arrive late).
      if (turn && rt.codexEndedTurns.includes(turn)) return
      switch (p.event) {
        case "SessionStart":
          if (pl.session_id) this.patch(rt, { agentSessionId: pl.session_id, meta: { ...rt.info.meta, transcriptPath: pl.transcript_path ?? null } })
          break
        case "UserPromptSubmit":
          if (turn && rt.codexAskedTurns.includes(turn)) break
          rt.turnPrompt = null
          this.patch(rt, { status: "working", attention: null })
          break
        case "PermissionRequest":
          if (turn) rt.codexAskedTurns = [...rt.codexAskedTurns.slice(-19), turn]
          this.patch(rt, { status: "waiting", attention: "permission" })
          // Nothing reports the answer: the screen says when the prompt is gone (it may have seen it already).
          if (rt.turnPrompt !== "shown") rt.turnPrompt = "reported"
          this.scheduleProbe(rt)
          break
        // A turn ends: done (Stop), or cut short with Esc (Interrupt).
        case "Stop":
        case "Interrupt":
          this.endCodexTurn(rt, turn, typeof pl.last_assistant_message === "string" && pl.last_assistant_message ? pl.last_assistant_message : null)
          break
      }
      return
    }
    if (p.agent === "antigravity") return this.onAntigravityHook(rt, p.event, pl)
    if (p.agent === "grok") return this.onGrokHook(rt, p.event, pl)
    // arco's ACP bridge reports turns the way Claude Code's hooks do.
    if (p.agent === "claude" || p.agent === "acp") {
      switch (p.event) {
        case "SessionStart":
          this.patch(rt, { agentSessionId: pl.session_id ?? rt.info.agentSessionId, meta: { ...rt.info.meta, transcriptPath: pl.transcript_path ?? null } })
          break
        case "UserPromptSubmit":
          this.patch(rt, { status: "working", attention: null })
          break
        // A turn ends: done (Stop), or cut short (Interrupt: Esc, a denied permission, a rewind).
        case "Stop":
        case "Interrupt": {
          const last = typeof pl.last_assistant_message === "string" ? pl.last_assistant_message : null
          const now = Date.now()
          this.patch(rt, { status: "waiting", attention: null, meta: { ...rt.info.meta, lastTurnAt: now, ...(last ? { lastMessage: last, lastMessageAt: now } : {}) } })
          this.afterTurn(rt)
          break
        }
        // Instead of Stop when an API error ended the turn.
        case "StopFailure": {
          const last = typeof pl.last_assistant_message === "string" && pl.last_assistant_message.trim() ? pl.last_assistant_message : null
          this.onStopFailure(rt, String(pl.error ?? "unknown"), String(pl.error_details ?? ""), last)
          break
        }
        case "Notification": {
          const msg = String(pl.message ?? "")
          this.patch(rt, { status: "waiting", attention: notificationAttention(pl), meta: { ...rt.info.meta, lastNotification: msg } })
          break
        }
      }
    } else if (p.agent === "codex") {
      const type = String(pl.type ?? "")
      const threadId: string | null = pl["thread-id"] ?? pl.thread_id ?? null
      const turnId: string | null = typeof pl["turn-id"] === "string" ? pl["turn-id"] : null
      const known = rt.info.agentSessionId
      // Its hooks say when turns end, with the same turn ids.
      if (rt.codexHooks || (turnId && rt.codexEndedTurns.includes(turnId))) return
      // Codex's TUI also runs short helper threads (no rollout) whose turn ends arrive here too;
      // only the session's own thread counts.
      if (threadId && known && threadId !== known) return
      if (/approval|permission/i.test(type)) {
        this.patch(rt, { status: "waiting", attention: "permission" })
        return
      }
      const finish = () => {
        if (rt.codexHooks || (turnId && rt.codexEndedTurns.includes(turnId))) return
        if (turnId) rt.codexEndedTurns = [...rt.codexEndedTurns.slice(-19), turnId]
        this.patch(rt, {
          status: "waiting",
          attention: null,
          // With records the id comes from the rollout, which is always the real thread.
          agentSessionId: rt.info.agentSessionId ?? (this.watcher ? null : threadId),
          meta: { ...rt.info.meta, lastMessage: pl["last-assistant-message"] ?? null, lastMessageAt: Date.now(), lastTurnAt: Date.now() },
        })
        this.afterTurn(rt)
      }
      if (threadId && !known && this.watcher) {
        // Not matched to its rollout yet: read the records first, so a helper thread's turn end
        // doesn't end the session's turn.
        this.rescanSoon()
        setTimeout(() => {
          const now = rt.info.agentSessionId
          if (!now || now === threadId) finish()
        }, 1500)
        return
      }
      finish()
    }
  }

  /** A Codex turn its hooks say ended, counted once. */
  endCodexTurn(rt: Runtime, turn: string | null, last: string | null) {
    if (turn) rt.codexEndedTurns = [...rt.codexEndedTurns.slice(-19), turn]
    rt.turnPrompt = null
    const now = Date.now()
    this.patch(rt, { status: "waiting", attention: null, meta: { ...rt.info.meta, lastTurnAt: now, ...(last ? { lastMessage: last, lastMessageAt: now } : {}) } })
    this.afterTurn(rt)
  }

  /**
   * Codex opened with arco's hooks and nothing to do, on its review of them, for the user to trust
   * them (once per account; arco never writes that trust). The session ends once Codex trusts them,
   * or once its review is answered without.
   */
  async reviewCodexHooks(id: string | null): Promise<{ account: string; trust: CodexHooksTrust; session: SessionInfo | null }> {
    const a = this.codexAccounts(id ?? defaultAccountId("codex"))[0]!
    const home = codexHome(a.profileDir)
    const trust = codexHooksTrust(home, selfCommand())
    if (trust.state === "trusted") return { account: a.id, trust, session: null }
    const open = this.signingIn().get(a.id)
    if (open) throw new ArcoError("invalid_state", `${a.id} has a sign-in or review open in ${open}.`, `arco attach ${open}`)
    const s = await this.createSession(
      { agent: "codex", cwd: paths.home, worktree: false, title: `review hooks ${a.id}`, accountId: a.id, kind: "login" },
      { argv: codexReviewArgv(selfCommand(), paths.home, a.gateway) },
    )
    const rt = this.rt(s.id)
    let asked = false
    const timer = setInterval(() => {
      if (!rt.pty || rt.pty.exited) return clearInterval(timer)
      if (rt.info.meta.blocker === "hooks review") asked = true
      const trusted = codexHooksTrust(home, selfCommand()).state === "trusted"
      if (!trusted && !(asked && !rt.info.meta.blocker)) return
      clearInterval(timer)
      rt.stopRequested = true
      rt.pty.kill()
    }, 1000)
    return { account: a.id, trust, session: s }
  }

  /**
   * agy's hooks: SessionStart before the first model call, PreInvocation before every model call,
   * Stop when the agent loop stops. Each names the conversation; the session's is the first one seen,
   * and hooks of its own sub-agents' conversations are left out.
   */
  onAntigravityHook(rt: Runtime, event: string, pl: any) {
    // The agent moved on: whatever prompt was up has been answered.
    rt.turnPrompt = null
    const conv = typeof pl.conversationId === "string" && pl.conversationId ? pl.conversationId : null
    // agy's own sub-agents work in conversations of their own under the same root: only the root
    // speaks for the session.
    const root = typeof pl.rootConversationId === "string" && pl.rootConversationId ? pl.rootConversationId : null
    if (conv && root && conv !== root) return
    const known = rt.info.agentSessionId
    if (conv && known && conv !== known) return
    if (conv && !known) {
      this.patch(rt, { agentSessionId: conv, meta: { ...rt.info.meta, transcriptPath: typeof pl.transcriptPath === "string" ? pl.transcriptPath : null } })
    } else if (typeof pl.transcriptPath === "string" && pl.transcriptPath !== rt.info.meta.transcriptPath) {
      this.setMeta(rt, { transcriptPath: pl.transcriptPath })
    }
    switch (event) {
      case "SessionStart":
      case "PreInvocation":
        if (rt.info.status !== "working" || rt.info.attention) this.patch(rt, { status: "working", attention: null })
        break
      case "Stop": {
        // Still going (a continuation, or sub-agents of its own at work): not the end of the turn.
        if (pl.fullyIdle === false || pl.continuationActive === true) break
        const file = typeof rt.info.meta.transcriptPath === "string" ? rt.info.meta.transcriptPath : null
        const last = file ? antigravityLastText(file) : null
        const now = Date.now()
        const usage = this.antigravityUsage(file, now)
        this.patch(rt, { status: "waiting", attention: null, meta: { ...rt.info.meta, lastTurnAt: now, ...(last ? { lastMessage: last, lastMessageAt: now } : {}), ...(usage ? { usage } : {}) } })
        this.afterTurn(rt)
        this.refreshAntigravityLimits()
        break
      }
    }
  }

  /** A session's tokens from its transcript, with the plan's limits as `agy usage` last gave them. */
  antigravityUsage(file: string | null, now: number): UsageInfo | null {
    const t = file ? antigravityTranscriptUsage(file) : null
    const limits = this.agyLimits.limits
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

  /** Re-read the plan's limits after a turn, at most every 10 minutes (`agy usage` takes seconds). */
  refreshAntigravityLimits() {
    const l = this.agyLimits
    if (l.pending || Date.now() - l.at < 10 * 60_000) return
    l.pending = true
    void antigravityPlanLimits()
      .then((limits) => {
        l.at = Date.now()
        if (!limits) return
        l.limits = limits
        for (const rt of this.runtimes.values()) {
          if (rt.info.agent !== "antigravity" || !rt.info.meta.lastTurnAt) continue
          const u = (rt.info.meta.usage as UsageInfo | undefined) ?? this.antigravityUsage(null, l.at)
          if (u) this.setMeta(rt, { usage: { ...u, limits, limitsSource: "reported", updatedAt: l.at } })
        }
      })
      .catch(() => {})
      .finally(() => {
        l.pending = false
      })
  }

  /**
   * grok's hooks (Claude-style events, camelCase payloads). The session id is the one arco gave it
   * with --session-id; SessionStart corrects it if grok chose another, and other sessions' hooks
   * (its own sub-agents') are left out.
   */
  onGrokHook(rt: Runtime, event: string, pl: any) {
    const sid = typeof (pl.sessionId ?? pl.session_id) === "string" ? String(pl.sessionId ?? pl.session_id) : null
    const known = rt.info.agentSessionId
    if (event === "SessionStart") {
      if (sid && sid !== known) this.patch(rt, { agentSessionId: sid })
      return
    }
    if (sid && known && sid !== known) return
    // The agent moved on: whatever prompt was up has been answered.
    if (event !== "Notification") rt.turnPrompt = null
    switch (event) {
      case "UserPromptSubmit":
        this.patch(rt, { status: "working", attention: null })
        break
      // A turn ends: done (Stop), cut short (StopCancelled: an interrupt, a declined permission, the
      // turn limit), or on an API error (StopFailure).
      case "Stop":
      case "StopCancelled":
      case "StopFailure": {
        this.readGrokUsage(rt)
        const said = pl.lastAssistantMessage ?? pl.last_assistant_message
        const last = typeof said === "string" && said.trim() ? said : null
        if (event === "StopFailure") {
          this.onStopFailure(rt, String(pl.error ?? ""), String(pl.errorDetails ?? pl.error_details ?? ""), last)
          break
        }
        const now = Date.now()
        this.patch(rt, { status: "waiting", attention: null, meta: { ...rt.info.meta, lastTurnAt: now, ...(last ? { lastMessage: last, lastMessageAt: now } : {}) } })
        this.afterTurn(rt)
        break
      }
      case "Notification": {
        const msg = String(pl.message ?? "")
        const attention = notificationAttention({ notification_type: pl.notificationType ?? pl.notification_type, message: msg })
        this.patch(rt, { status: "waiting", attention, meta: { ...rt.info.meta, lastNotification: msg } })
        // Nothing reports the answer: the screen shows when the prompt is gone.
        if (attention === "permission") {
          rt.turnPrompt = "reported"
          this.scheduleProbe(rt)
        }
        break
      }
    }
  }

  /** The session's tokens and cost as grok keeps them, read as a turn ends (and once more, in case grok writes them just after). */
  readGrokUsage(rt: Runtime) {
    const read = () => {
      const id = rt.info.agentSessionId
      const usage = id ? grokSessionUsage(id, rt.info.worktreePath) : null
      if (usage && usageChanged(rt.info.meta.usage as UsageInfo | undefined, usage)) this.setMeta(rt, { usage })
    }
    read()
    setTimeout(read, 1500)
  }

  /** New records were just written (a session started or a turn ended): read them now. */
  rescanSoon() {
    if (!this.watcher) return
    this.watcher.requestFull()
    setTimeout(() => void this.watchTick(), 700)
  }

  /**
   * arco's grok hooks and MCP table are there only while arco runs grok (a session adds them as it
   * starts), unless the user installed them to stay: while any hook of the user's exists, grok asks
   * for folder trust in nearly every folder, arco's sessions or not.
   */
  releaseGrokSetup(all = false) {
    if (existsSync(grokKeepFile())) return
    if (!all && [...this.runtimes.values()].some((r) => r.info.agent === "grok" && r.pty && !r.pty.exited)) return
    // Only entries that run this arco: another arco's (an installed one, while this is a test or a
    // checkout) may be in use by its sessions, or installed to stay.
    if (!grokSetupStatus(selfCommand()).some((e) => e.state === "installed")) return
    const r = removeGrokSetup()
    if (r.hooks.changed || r.mcp.changed) log("grok: no arco session runs grok; arco's hooks file and MCP entry removed")
  }

  /**
   * A turn ended on an API error (Claude's and grok's StopFailure): the plan's limit makes the session
   * limited until it takes a new prompt; any other error marks the turn failed.
   */
  onStopFailure(rt: Runtime, error: string, details: string, last: string | null) {
    const now = Date.now()
    const meta = { ...rt.info.meta, lastTurnAt: now, ...(last ? { lastMessage: last, lastMessageAt: now } : {}) }
    // The agent's own last message often already says it, details included.
    const text = last && details && last.includes(details) ? last : [details, last].filter(Boolean).join(" · ")
    if (isLimitError(error, text)) {
      this.patch(rt, { status: "waiting", attention: "input", meta: { ...meta, blocker: "usage limit", blockerFrom: "hook", lastError: (details || last || error).slice(0, 500) } }, "blocked")
      this.onLimit(rt, [details, last, error])
    } else {
      this.patch(rt, { status: "waiting", attention: null, meta })
      this.failTurn(rt, error, text || error)
    }
    this.afterTurn(rt)
  }

  /**
   * The turn ended on an error other than the plan's limit: it shows as failed. After a passing one
   * (a per-minute rate limit, an overloaded server) arco asks the agent once to go on, a little
   * later, unless someone does first.
   */
  failTurn(rt: Runtime, error: string, message: string) {
    const at = Date.now()
    const retry = isTransientError(error, message) && rt.autoRetries === 0 && rt.info.kind === "task"
    const retryAt = retry ? at + retryDelayMs(message) : null
    const failed: TurnFailure = { error, message: message.replace(/\s+/g, " ").trim().slice(0, 500), at, retryAt }
    this.cancelRetry(rt)
    this.patch(rt, { status: "waiting", attention: retry ? null : "error", meta: { ...rt.info.meta, turnFailed: failed } }, "turn_failed")
    if (retryAt) rt.retryTimer = setTimeout(() => void this.retryTurn(rt), retryAt - at)
  }

  cancelRetry(rt: Runtime) {
    if (rt.retryTimer) clearTimeout(rt.retryTimer)
    rt.retryTimer = null
  }

  async retryTurn(rt: Runtime) {
    rt.retryTimer = null
    const failed = rt.info.meta.turnFailed as TurnFailure | null | undefined
    if (!failed?.retryAt || rt.info.status !== "waiting" || !rt.pty || rt.pty.exited) return
    rt.autoRetries++
    try {
      await this.inject(rt, RETRY_PROMPT, true)
      // Given work again: until it takes it, it's working on that, not failed.
      this.patch(rt, { attention: null, meta: { ...rt.info.meta, turnFailed: null, askedAt: Date.now() } }, "turn_retried")
    } catch {
      // A dialog is up, or the agent is gone: it's for a person now.
      this.patch(rt, { attention: "error", meta: { ...rt.info.meta, turnFailed: { ...failed, retryAt: null } } })
    }
  }

  afterTurn(rt: Runtime) {
    if (!rt.info.meta.turnFailed) rt.autoRetries = 0
    // When the turn ended, for sub-agents: one that ended after it was last given work has finished.
    // A turn that ends also ends any run of crash recoveries (continueSessions).
    this.setMeta(rt, { turnEndedAt: Date.now(), recoveries: null })
    void this.checkpoint(rt)
    // News on its pull request that came mid-turn, else the next queued message.
    if (typeof rt.info.meta.prPending === "string" || queueOf(rt.info).length) setTimeout(() => void this.nextUp(rt), 1500)
    this.rescanSoon()
    // A turn can end because a plan limit was hit; only the screen says so.
    if (rt.pty && !rt.pty.exited) setTimeout(() => void this.probeScreen(rt).catch(() => {}), 600)
    if (rt.info.repoPath) this.scheduleConflictScan(rt.info.repoPath)
    if (rt.info.kind === "review") this.checkReview(rt)
    this.pipelines.onTurnEnd(rt.info.id)
  }

  // ---------------------------------------------------------------- review + coordination

  /**
   * Go on with the same conversation on another account of the same provider, or with another model
   * or effort: between turns the agent is stopped and resumed by its conversation id. For another
   * account, the conversation's record is copied into that account's profile first. Another provider
   * can't take over a conversation; that is a hand-off.
   */
  async switchSession(p: { id: string; accountId?: string | null; model?: string | null; effort?: string | null; force?: boolean }): Promise<SessionInfo> {
    const rt = this.rt(p.id)
    const a = rt.info
    const label = adapterFor(a.agent).label
    if (a.kind === "external") throw new ArcoError("invalid_state", `arco didn't start ${a.id}; adopt it to continue it in arco, then switch it.`, `arco adopt ${a.id}`)
    if (a.kind === "login" || a.agent === "shell") throw new ArcoError("invalid_state", `${a.id} is a ${a.kind === "login" ? "sign-in" : "shell"} session; it has no account or model to switch.`)
    if (a.meta.handedOffTo) throw new ArcoError("invalid_state", `${a.id} was handed off to ${String(a.meta.handedOffTo)}; switch that one.`, `arco switch ${String(a.meta.handedOffTo)}`)
    const provider = providerForAgent(a.agent)!
    const current = (a.accountId ? this.store.getAccount(a.accountId) : null) ?? this.store.getAccount(defaultAccountId(provider)) ?? null
    let target = current
    const asked = typeof p.accountId === "string" && p.accountId.trim() ? p.accountId.trim() : null
    if (asked) {
      const named = asked.includes(":") ? asked.split(":")[0]! : null
      if (named && named !== provider) {
        throw new ArcoError(
          "invalid_arguments",
          `${asked} is a ${named} account and ${a.id} runs ${a.agent}. Another agent can't take over a conversation; a hand-off starts it fresh with a summary.`,
          `arco handoff ${a.id} --agent ${named} --account ${asked}`,
        )
      }
      if (asked === "auto") throw new ArcoError("invalid_arguments", "Name the account to switch to.", "arco account ls")
      target = resolveAccount(this.store, a.agent, asked)
      this.needKey(target)
    }
    const pick = (v: string | null | undefined, cur: unknown) => (v === undefined ? (typeof cur === "string" ? cur : null) : v === null || v.trim() === "" || v.trim() === "default" ? null : v.trim())
    const model = pick(p.model, a.meta.model)
    const effort = pick(p.effort, a.meta.effort)
    const accountChanged = Boolean(target && current && target.id !== current.id)
    if (!accountChanged && model === ((a.meta.model as string | undefined) ?? null) && effort === ((a.meta.effort as string | undefined) ?? null)) {
      throw new ArcoError("invalid_arguments", `${a.id} already runs ${[current?.id, model ?? "its default model", effort ? `effort ${effort}` : null].filter(Boolean).join(", ")}; pass --account, --model or --effort.`)
    }
    if (effort && p.effort !== undefined && !EFFORT_AGENTS.includes(a.agent)) {
      throw new ArcoError("invalid_arguments", `arco can't set effort for ${a.agent}${a.agent === "opencode" ? "; put it in the model as provider/model#variant" : ""}.`)
    }
    const again = [
      `arco switch ${a.id}`,
      asked ? ` --account ${target!.id}` : "",
      p.model !== undefined ? ` --model ${model ?? "default"}` : "",
      p.effort !== undefined ? ` --effort ${effort ?? "default"}` : "",
    ].join("")
    if (accountChanged && !CARRY_PROVIDERS.includes(provider)) {
      throw new ArcoError(
        "unsupported",
        `${label} keeps its conversations where arco can't move them, so this one can't change account. A hand-off continues the task on ${target!.id}, told what happened.`,
        `arco handoff ${a.id} --agent ${a.agent} --account ${target!.id}`,
      )
    }
    if (!a.agentSessionId || !adapterFor(a.agent).canResume(a)) {
      throw new ArcoError("not_resumable", `arco never learned ${label}'s conversation id for ${a.id}, so it can't continue the conversation.`)
    }
    if (!existsSync(a.worktreePath)) throw new ArcoError("not_found", `Worktree ${a.worktreePath} no longer exists.`)
    const step = a.meta.pipeline as { run: string } | undefined
    if (step) {
      let running = false
      try {
        running = this.pipelines.get(step.run).status === "running"
      } catch {}
      if (running) throw new ArcoError("invalid_state", `${a.id} is a step of pipeline run ${step.run}; stop the run first.`, `arco runs stop ${step.run}`)
    }
    const alive = () => Boolean(rt.pty && !rt.pty.exited)
    if (alive() && a.status === "working" && !p.force) {
      throw new ArcoError("busy", `${a.id} is in the middle of a turn; switching now stops that turn where it is.`, `${again} --force`)
    }
    // Find the record before anything stops, so a conversation that can't move keeps running.
    let fromHome: string | null = null
    let toHome: string | null = null
    if (accountChanged) {
      fromHome = agentHome(current!)
      toHome = agentHome(target!)
      if (!fromHome || !toHome) throw new ArcoError("unsupported", `arco doesn't know where ${label} keeps its conversations.`)
      if (samePath(fromHome, toHome)) throw new ArcoError("invalid_state", `${current!.id} and ${target!.id} use the same folder (${fromHome}); there is nothing to switch.`)
      if (!findConversation(provider, fromHome, a.agentSessionId)) {
        throw new ArcoError("not_found", `${label}'s record of conversation ${a.agentSessionId} isn't under ${fromHome}, so arco can't carry it to ${target!.id}.`)
      }
    }

    if (alive()) {
      await new Promise<void>((resolve, reject) => {
        const timers: ReturnType<typeof setTimeout>[] = []
        const done = () => {
          for (const t of timers) clearTimeout(t)
          resolve()
        }
        rt.restart = done
        rt.pty!.kill(false)
        timers.push(setTimeout(() => rt.restart === done && rt.pty?.kill(true), 5000))
        timers.push(
          setTimeout(() => {
            if (rt.restart !== done) return
            rt.restart = null
            reject(new ArcoError("still_running", `${a.id} didn't stop, so arco left it running on ${current?.id ?? "its account"}.`, `arco stop ${a.id} --force`))
          }, 9000),
        )
      })
    }

    const meta: Record<string, unknown> = { ...rt.info.meta, blocker: null, blockerFrom: null, phase: null }
    if (model) meta.model = model
    else delete meta.model
    if (effort) meta.effort = effort
    else delete meta.effort
    // The conversation's totals so far: what the account it leaves took (usage.ts splits them).
    let before: UsageInfo | null = null
    if (accountChanged) {
      // Copied after the agent stopped, so the copy has every last line.
      const source = findConversation(provider, fromHome!, a.agentSessionId)!
      before = (await AgentWatcher.readRecord({ provider, accountId: current!.id, dir: fromHome! }, source))?.usage ?? null
      const carried = carryConversation({ provider, source, fromHome: fromHome!, toHome: toHome!, codexProvider: provider === "codex" ? codexProviderOf(target!) : null })
      recordCarried(carried, { sessionId: a.id, fromAccount: current!.id, toAccount: target!.id })
      meta.transcriptPath = carried.file
    }
    const switched = { at: Date.now(), from: current?.id ?? null, to: target?.id ?? null, model, effort, ...(accountChanged ? { usage: before } : {}) }
    meta.switches = [...((rt.info.meta.switches as unknown[]) ?? []), switched]
    this.store.addEvent(a.id, "switched", switched)
    this.patch(rt, { accountId: target?.id ?? a.accountId, attention: null, meta })
    const what = [accountChanged ? target!.id : null, p.model !== undefined ? (model ?? "default model") : null, p.effort !== undefined ? `effort ${effort ?? "default"}` : null].filter(Boolean).join(", ")
    rt.mirror.write(`\r\n\x1b[2m[arco] switched to ${what}; resuming the conversation…\x1b[0m\r\n`)
    this.spawnAgent(rt, true)
    return this.view(rt)
  }

  /**
   * Continue a task with another agent (or account) in the same worktree and branch, e.g. when one
   * hits its usage limit. The old agent is stopped first so two agents never edit the files at once,
   * and the worktree moves to the new session, so removing the old one keeps it.
   */
  async handoff(p: {
    id: string
    /** "auto": another installed provider if there is one, else the same provider on another account. */
    agent: AgentKind | "auto"
    model?: string
    accountId?: string | null
    transport?: "tui" | "acp"
    approve?: "ask" | "auto"
    message?: string
  }): Promise<SessionInfo> {
    const from = this.rt(p.id)
    const a = from.info
    let agent = p.agent
    if (agent === "auto") {
      const installed = Object.entries(await detectAgents())
        .filter(([k, v]) => v.installed && k !== "shell")
        .map(([k]) => k as AgentKind)
      agent = pickReviewer(a.agent, installed)
    }
    if (!agent || !(PROVIDERS as string[]).includes(agent)) {
      throw new ArcoError("invalid_arguments", "Hand off to an agent with --agent claude|codex|opencode|auto.")
    }
    // Staying with the same provider only helps on another login: limits are per account.
    const account = resolveAccount(this.store, agent, p.accountId ?? "auto", this.busyByAccount(), agent === a.agent && a.accountId ? [a.accountId] : [])
    this.needKey(account)
    if (a.kind !== "task") throw new ArcoError("invalid_state", `Only task sessions can be handed off; ${a.id} is a ${a.kind} session.`)
    if (a.meta.handedOffTo) throw new ArcoError("invalid_state", `${a.id} was already handed off to ${String(a.meta.handedOffTo)}.`, `arco handoff ${String(a.meta.handedOffTo)}`)
    const step = a.meta.pipeline as { run: string } | undefined
    if (step) {
      let running = false
      try {
        running = this.pipelines.get(step.run).status === "running"
      } catch {}
      if (running) throw new ArcoError("invalid_state", `${a.id} is a step of pipeline run ${step.run}; stop the run first.`, `arco runs stop ${step.run}`)
    }
    if (!existsSync(a.worktreePath)) throw new ArcoError("not_found", `Worktree ${a.worktreePath} no longer exists.`)

    // What the next agent needs to know, read before the old session stops.
    await from.mirror.snapshot(0)
    const screen = from.mirror.screenText()
    let base: string | null = null
    let changes: string[] = []
    if (a.repoPath) {
      const snap = await G.snapshot(a.worktreePath, `refs/arco/snapshots/${a.id}`)
      base = (a.baseRef && (await G.mergeBase(a.worktreePath, a.baseRef, snap.commit))) ?? snap.head
      if (base) changes = (await G.changedFiles(a.worktreePath, base, snap.commit)).map((f) => `${f.status} ${f.path}`)
    }
    // A chain of hand-offs keeps the original task, not the previous hand-off prompt.
    const task = String(a.meta.task ?? a.prompt ?? a.title)
    const reason = a.meta.blocker === "usage limit" ? "it hit its usage limit" : null

    from.stopRequested = true
    from.pendingLaunch = null
    // The runtime drops its pty when the process exits.
    const alive = () => Boolean(from.pty && !from.pty.exited)
    if (alive()) {
      from.pty!.kill(false)
      for (let i = 0; i < 50 && alive(); i++) await Bun.sleep(100)
      if (alive()) from.pty!.kill(true)
      for (let i = 0; i < 30 && alive(); i++) await Bun.sleep(100)
      if (alive()) throw new ArcoError("still_running", `${a.id} didn't stop, so arco won't start a second agent in its worktree.`, `arco stop ${a.id} --force`)
    } else if (a.status !== "stopped" && a.status !== "exited" && a.status !== "failed") {
      this.patch(from, { status: "stopped" })
    }

    const next = await this.createSession({
      agent,
      model: p.model,
      accountId: account?.id ?? null,
      cwd: a.worktreePath,
      worktree: false,
      baseRef: a.baseRef ?? undefined,
      parentId: a.id,
      title: a.title,
      transport: p.transport,
      approve: p.approve,
      prompt: handoffPrompt({
        fromLabel: adapterFor(a.agent).label,
        task,
        reason,
        base,
        changes,
        screen,
        note: p.message ?? null,
      }),
    })
    const to = this.rt(next.id)
    const owned = Boolean(a.meta.ownsWorktree)
    this.setMeta(from, { ownsWorktree: false, handedOffTo: next.id })
    this.setMeta(to, { ownsWorktree: owned, handoffFrom: a.id, task })
    this.store.addEvent(a.id, "handed_off", { to: next.id, agent, accountId: next.accountId, reason })
    this.store.addEvent(next.id, "handoff_from", { from: a.id, agent: a.agent })
    return this.view(to)
  }

  async startReview(p: { id: string; agent?: AgentKind | "auto"; accountId?: string | null; autoApply?: boolean; model?: string }) {
    const author = this.rt(p.id)
    const a = author.info
    if (!a.repoPath) throw new ArcoError("not_a_repo", "Only sessions inside a git repository can be reviewed.")
    const snap = await G.snapshot(a.worktreePath, `refs/arco/snapshots/${a.id}`)
    const base = (a.baseRef && (await G.mergeBase(a.worktreePath, a.baseRef, snap.commit))) ?? snap.head ?? snap.commit
    const installed = Object.entries(await detectAgents())
      .filter(([k, v]) => v.installed && k !== "shell")
      .map(([k]) => k as AgentKind)
    const cfg = loadRepoConfig(a.repoPath)
    // An explicit reviewer, then the repo's arco.toml, then the user's review profile, then auto.
    const prof = loadSettings().profiles.review
    const profAgent = prof.agent && prof.agent !== "auto" ? prof.agent : null
    const requested = p.agent && p.agent !== "auto" ? p.agent : cfg.review.agent !== "auto" ? cfg.review.agent : profAgent
    const agent = requested ?? pickReviewer(a.agent, installed)
    // The profile's model and effort were chosen for its agent.
    const model = p.model ?? (profAgent === agent ? prof.model : null)
    const effort = profAgent === agent ? prof.effort : null
    const account = resolveAccount(this.store, agent, p.accountId ?? (profAgent === agent && prof.account ? prof.account : "auto"), this.busyByAccount(), a.accountId ? [a.accountId] : [])
    this.needKey(account)
    const round = ((a.meta.reviewRounds as number) ?? 0) + 1

    const id = shortId()
    const location = cfg.worktree.location ?? loadUserConfig().worktree.location
    const wt = await G.createWorktree({ repoRoot: a.repoPath, slug: `review-${a.id}-${round}`, sessionId: id, detachAt: snap.commit, location })
    const prompt = reviewPrompt({ author: a, mergeBase: base, snapshot: snap.commit, guidelines: cfg.review.guidelines })
    const now = Date.now()
    const info: SessionInfo = {
      id,
      title: `review: ${a.title}`.slice(0, 80),
      kind: "review",
      agent,
      accountId: account?.id ?? null,
      repoPath: a.repoPath,
      worktreePath: wt.path,
      branch: null,
      baseRef: base,
      status: "starting",
      attention: null,
      done: false,
      agentSessionId: null,
      pid: null,
      exitCode: null,
      prompt,
      parentId: a.id,
      createdAt: now,
      updatedAt: now,
      lastActivityAt: null,
      attached: 0,
      cols: a.cols,
      rows: a.rows,
      meta: { statusSource: adapterFor(agent).statusSource, ownsWorktree: true, reviewOf: a.id, snapshot: snap.commit, round, ...(model ? { model } : {}), ...(effort ? { effort } : {}) },
    }
    this.store.insertSession(info)
    this.store.addEvent(a.id, "review_requested", { reviewer: id, agent, round })
    const rt = this.newRuntime(info)
    this.runtimes.set(id, rt)
    this.setMeta(author, { reviewRounds: round, latestReview: id, autoApply: p.autoApply ?? author.info.meta.autoApply ?? false })
    this.launch(rt, { resume: false, setup: null })
    return this.view(rt)
  }

  checkReview(rt: Runtime) {
    if (rt.info.meta.reviewReady) return
    const review = readReview(rt.info.worktreePath)
    if (!review) return
    this.patch(rt, { done: true, meta: { ...rt.info.meta, reviewReady: true, verdict: review.verdict } }, "review_ready")
    this.pipelines.onReview(rt.info.id, review.verdict)
    const authorId = rt.info.parentId
    const author = authorId ? this.runtimes.get(authorId) : undefined
    if (!author) return
    this.setMeta(author, { reviewVerdict: review.verdict, reviewReadyId: rt.info.id })
    if (author.info.meta.autoApply && review.verdict === "changes_requested") {
      const rounds = (author.info.meta.reviewRounds as number) ?? 1
      if (rounds <= ((author.info.meta.maxReviewRounds as number) ?? 2)) void this.applyReview(rt.info.id).catch((e) => log("auto apply failed", String(e)))
    }
  }

  async applyReview(reviewId: string) {
    const rv = this.rt(reviewId)
    const review = readReview(rv.info.worktreePath)
    if (!review) throw new ArcoError("not_ready", "That review has not been written yet.")
    const author = rv.info.parentId ? this.runtimes.get(rv.info.parentId) : undefined
    if (!author) throw new ArcoError("not_found", "The reviewed session no longer exists.")
    const text = feedbackPrompt(rv.info.agent, review)
    if (!author.pty || author.pty.exited) {
      if (!adapterFor(author.info.agent).canResume(author.info)) throw new ArcoError("not_running", "The author session is not running and cannot be resumed.")
      this.spawnAgent(author, true)
      await Bun.sleep(4000)
    }
    await this.inject(author, text, true)
    this.patch(author, { done: false, status: "working" }, "review_applied")
    return { ok: true }
  }

  /** Type text into a session as if pasted, then optionally press Enter. */
  async inject(rt: Runtime, text: string, submit: boolean) {
    if (!rt.pty || rt.pty.exited) throw new ArcoError("not_running", `Session ${rt.info.id} is not running.`, `arco resume ${rt.info.id}`)
    // Given something to do: a retry arco was about to send isn't needed.
    this.cancelRetry(rt)
    // Typing into a dialog answers it (Enter picks its default), so wait until the user has.
    await this.probeScreen(rt).catch(() => {})
    if (rt.info.meta.blocker && rt.info.meta.blocker !== "usage limit") {
      throw new ArcoError("blocked", `${rt.info.id} is showing a ${String(rt.info.meta.blocker)} dialog; answer it first so arco doesn't type into it.`, `arco attach ${rt.info.id}`)
    }
    const body = text.replace(/\r?\n/g, "\r")
    if (rt.mirror.bracketedPaste) rt.pty.write(`\x1b[200~${text}\x1b[201~`)
    else rt.pty.write(body)
    if (submit) {
      // Codex takes an Enter that closely follows pasted text as part of the paste (at 150 ms it
      // never submits); 800 ms after, it does. Other agents don't mind the wait.
      await Bun.sleep(800)
      if (!rt.pty || rt.pty.exited) return
      rt.pty.write("\r")
    }
  }

  // ---------------------------------------------------------------- sub-agents

  /** The arco tools (arco mcp) for an agent arco starts, unless it is as deep as sub-agents go. */
  mcpFor(info: SessionInfo): LaunchContext["mcp"] {
    if (info.kind !== "task" || info.agent === "shell") return null
    if (!loadUserConfig().subagents.enabled) return null
    if (Number(info.meta.depth ?? 0) >= SUBAGENT_LIMITS.depth) return null
    return { argv: [...selfCommand(), "mcp"], env: { ARCO_SESSION_ID: info.id, ARCO_SOCKET: socketPath(), ARCO_HOME: paths.home } }
  }

  children(parentId: string): Runtime[] {
    return [...this.runtimes.values()].filter((r) => r.info.parentId === parentId && roleOf(r.info))
  }

  /** A sub-agent, checked to belong to the parent when one is given. */
  childOf(parentId: string | null | undefined, id: string): Runtime {
    const rt = this.rt(String(id ?? ""))
    if (!roleOf(rt.info)) throw new ArcoError("invalid_arguments", `${rt.info.id} is not a sub-agent.`)
    if (parentId && rt.info.parentId !== parentId) throw new ArcoError("not_found", `${rt.info.id} is not a sub-agent of ${parentId}.`)
    return rt
  }

  async startSubagents(p: { parentId: string; tasks: SubagentTask[] }): Promise<SessionInfo[]> {
    const parent = this.rt(String(p.parentId ?? ""))
    const pi = parent.info
    const tasks = Array.isArray(p.tasks) ? p.tasks : []
    if (!tasks.length) throw new ArcoError("missing_argument", "Give at least one task.")
    if (tasks.length > SUBAGENT_LIMITS.perCall) throw new ArcoError("invalid_arguments", `At most ${SUBAGENT_LIMITS.perCall} sub-agents per call.`)
    const depth = Number(pi.meta.depth ?? 0) + 1
    if (depth > SUBAGENT_LIMITS.depth) {
      throw new ArcoError("too_deep", `Sub-agents nest ${SUBAGENT_LIMITS.depth} levels deep and ${pi.id} is already at the last level; do this work yourself.`)
    }
    const live = this.children(pi.id).filter((r) => childState(r.info) !== "ended").length
    if (live + tasks.length > SUBAGENT_LIMITS.live) {
      throw new ArcoError("too_many", `${pi.id} has ${live} sub-agents running; at most ${SUBAGENT_LIMITS.live} at once. Wait for some to finish, or stop ones you don't need.`)
    }
    for (const t of tasks) {
      if (typeof t?.task !== "string" || !t.task.trim()) throw new ArcoError("missing_argument", "Every sub-agent needs a task.")
      if (t.role !== undefined && !SUBAGENT_ROLES.includes(t.role)) throw new ArcoError("invalid_arguments", `Unknown role ${t.role}; research or build.`)
      if (t.agent !== undefined && !(PROVIDERS as string[]).includes(t.agent)) throw new ArcoError("invalid_arguments", `Unknown agent ${t.agent}; one of ${PROVIDERS.join(", ")}.`)
      if (t.type !== undefined && !isTaskType(t.type)) throw new ArcoError("invalid_arguments", `Unknown task type ${t.type}; one of ${TASK_TYPES.map((x) => x.id).join(", ")}.`)
    }
    // Build sub-agents branch from the parent's files as they are now, uncommitted changes included.
    let forkedAt: string | null = null
    if (tasks.some((t) => t.role === "build")) {
      if (!pi.repoPath) throw new ArcoError("not_a_repo", `Build sub-agents work in their own git worktree, and ${pi.worktreePath} is not in a git repository. Use research sub-agents here.`)
      forkedAt = (await G.snapshot(pi.worktreePath, `refs/arco/snapshots/${pi.id}`)).commit
    }
    const started: SessionInfo[] = []
    for (const t of tasks) {
      const role = t.role ?? "research"
      const title = (t.title?.trim() || t.task.trim().split("\n")[0]!).slice(0, 80)
      const info = await this.createSession(
        {
          agent: t.agent,
          taskType: t.type,
          model: t.model || undefined,
          effort: t.effort || undefined,
          cwd: pi.worktreePath,
          worktree: role === "build",
          baseRef: role === "build" ? forkedAt! : undefined,
          parentId: pi.id,
          title,
          prompt: subagentPrompt({ role, task: t.task, parent: pi, canNest: depth < SUBAGENT_LIMITS.depth }),
          cols: pi.cols,
          rows: pi.rows,
        },
        { meta: { role, depth, task: t.task, askedAt: Date.now(), ...(forkedAt && role === "build" ? { forkedAt } : {}) } },
      )
      this.store.addEvent(pi.id, "subagent_started", { id: info.id, role, agent: info.agent })
      started.push(info)
    }
    return started
  }

  /** What a finished sub-agent said, from its agent's records, else its screen. */
  async subagentMessage(rt: Runtime): Promise<{ text: string; source: string } | null> {
    const i = rt.info
    const db = i.agent === "opencode" ? (watchRoots(this.store).find((r) => r.provider === "opencode" && (!i.accountId || r.accountId === i.accountId))?.dir ?? null) : null
    const found = finalMessage(i, db ? path.join(db, "opencode.db") : null)
    if (found) return found
    await rt.mirror.snapshot(0)
    const screen = rt.mirror.screenText().trim()
    return screen ? { text: screen.split("\n").slice(-60).join("\n"), source: "screen" } : null
  }

  /** A build sub-agent's changes since it started (or since it was last pulled). */
  async subagentChanges(rt: Runtime) {
    const i = rt.info
    const base = String(i.meta.pulledCommit ?? i.meta.forkedAt ?? "")
    if (roleOf(i) !== "build" || !base || !existsSync(i.worktreePath)) return null
    const snap = await G.snapshot(i.worktreePath, `refs/arco/snapshots/${i.id}`)
    return { since: i.meta.pulledCommit ? "last pull" : "start", files: await G.changedFiles(i.worktreePath, base, snap.commit) }
  }

  async subagentReport(rt: Runtime, withMessage: boolean) {
    const v = childView(rt.info)
    const done = v.state === "finished" || v.state === "ended"
    const message = withMessage && done ? await this.subagentMessage(rt) : null
    const changes = done ? await this.subagentChanges(rt).catch(() => null) : null
    if (message) this.setMeta(rt, { reported: reportKey(rt.info) })
    return { ...v, message, changes }
  }

  /**
   * Wait until every sub-agent has finished its turn or ended, or with `any` until one has, or until
   * the timeout. One waiting on a person (a permission or trust prompt) keeps the wait going: the user
   * answers it in arco and the parent carries on. Without ids: the parent's sub-agents that are
   * working or haven't been reported since they finished.
   */
  async waitSubagents(conn: Conn, p: { parentId: string; ids?: string[]; any?: boolean; timeoutMs?: number }) {
    const parent = this.rt(String(p.parentId ?? ""))
    const pending = (r: Runtime) => {
      const s = childState(r.info)
      return s === "running" || s === "needs_input" || r.info.meta.reported !== reportKey(r.info)
    }
    const rts = p.ids?.length ? p.ids.map((id) => this.childOf(parent.info.id, id)) : this.children(parent.info.id).filter(pending)
    const timeout = Math.min(Math.max(Number(p.timeoutMs ?? 600_000), 1000), 3_600_000)
    const deadline = Date.now() + timeout
    let timedOut = false
    while (rts.length) {
      const states = rts.map((r) => childState(r.info))
      const running = states.filter((s) => s === "running" || s === "needs_input").length
      if (!running) break
      if (p.any && states.some((s) => s === "finished" || s === "failed" || s === "ended" || s === "limited")) break
      if (conn.socket.destroyed || this.stopping) break
      if (Date.now() >= deadline) {
        timedOut = true
        break
      }
      await Bun.sleep(400)
    }
    const agents = []
    for (const r of rts) agents.push(await this.subagentReport(r, true))
    return { timedOut, agents }
  }

  /** Send a sub-agent more work (or an answer); it counts as running until it ends that turn. */
  async messageSubagent(p: { parentId?: string; id: string; text: string }) {
    const rt = this.childOf(p.parentId, p.id)
    const text = String(p.text ?? "").trim()
    if (!text) throw new ArcoError("missing_argument", "Give the message to send.")
    if (!rt.pty || rt.pty.exited) {
      if (!adapterFor(rt.info.agent).canResume(rt.info)) throw new ArcoError("not_running", `${rt.info.id} has ended and can't be resumed.`)
      this.spawnAgent(rt, true)
      for (let i = 0; i < 40 && (!rt.pty || rt.info.status === "starting"); i++) await Bun.sleep(250)
      await Bun.sleep(1500)
    }
    await this.inject(rt, text, true)
    // A limit its records reported is for the records to lift: asked again, it is at work until they
    // say how this turn went.
    const lift = rt.info.meta.blockerFrom === "records" ? { blocker: null, blockerFrom: null, lastError: null } : {}
    this.patch(rt, { done: false, ...(rt.info.meta.blockerFrom === "records" ? { status: "working" as const, attention: null } : {}), meta: { ...rt.info.meta, ...lift, askedAt: Date.now() } }, "subagent_message")
    return childView(rt.info)
  }

  /**
   * Bring a build sub-agent's changes into its parent's checkout: a three-way merge of the parent's
   * files and the sub-agent's, from where the sub-agent started (or was last pulled). The result is
   * written as uncommitted changes; conflicting files keep both sides between conflict markers.
   */
  async pullSubagent(p: { parentId?: string; id: string }) {
    const child = this.childOf(p.parentId, p.id)
    const c = child.info
    if (roleOf(c) !== "build") throw new ArcoError("invalid_state", `${c.id} is a research sub-agent; it doesn't change files. Read its findings instead.`)
    const parent = this.rt(c.parentId!)
    const base = String(c.meta.pulledCommit ?? c.meta.forkedAt ?? "")
    if (!base || !c.repoPath) throw new ArcoError("invalid_state", `arco doesn't know where ${c.id} started, so it can't pull its changes.`)
    if (!existsSync(c.worktreePath)) throw new ArcoError("not_found", `${c.id}'s worktree ${c.worktreePath} no longer exists.`)
    if (!existsSync(parent.info.worktreePath)) throw new ArcoError("not_found", `${parent.info.id}'s checkout ${parent.info.worktreePath} no longer exists.`)
    const theirs = await G.snapshot(c.worktreePath, `refs/arco/snapshots/${c.id}`)
    const files = await G.changedFiles(c.worktreePath, base, theirs.commit)
    if (!files.length) return { status: "nothing", files, conflicts: [] as string[] }
    const ours = await G.snapshot(parent.info.worktreePath, `refs/arco/snapshots/${parent.info.id}`)
    const mt = await G.git(["merge-tree", "--write-tree", "--name-only", "--no-messages", `--merge-base=${base}`, ours.commit, theirs.commit], { cwd: c.repoPath, allowFail: true })
    if (mt.code !== 0 && mt.code !== 1) throw new ArcoError("git_failed", `git merge-tree failed (it needs git 2.40 or newer): ${mt.stderr.trim()}`)
    const [tree, ...rest] = mt.stdout.trim().split("\n")
    const conflicts = mt.code === 1 ? [...new Set(rest.map((l) => l.trim()).filter(Boolean))] : []
    const diff = await G.git(["diff", "--binary", "--no-color", "--no-ext-diff", "--no-renames", ours.tree, tree!], { cwd: c.repoPath })
    if (diff.stdout.trim()) {
      const patchFile = path.join(ensureDir(paths.sessionDir(c.id)), `pull-${Date.now()}.patch`)
      writeFileSync(patchFile, diff.stdout)
      try {
        const ap = await G.git(["apply", "--whitespace=nowarn", patchFile], { cwd: parent.info.worktreePath, allowFail: true })
        if (ap.code !== 0) throw new ArcoError("apply_failed", `Could not write ${c.id}'s changes into ${parent.info.worktreePath}: ${ap.stderr.trim()}`)
      } finally {
        rmSync(patchFile, { force: true })
      }
    }
    this.setMeta(child, { pulledCommit: theirs.commit, pulledAt: Date.now() })
    this.store.addEvent(parent.info.id, "subagent_pulled", { from: c.id, files: files.length, conflicts })
    if (parent.info.repoPath) this.scheduleConflictScan(parent.info.repoPath, 0)
    return { status: conflicts.length ? "conflicts" : diff.stdout.trim() ? "applied" : "nothing", files, conflicts }
  }

  // ---------------------------------------------------------------- conflicts

  scheduleConflictScan(repoPath: string, delay = 1500) {
    const t = this.conflictTimers.get(repoPath)
    if (t) clearTimeout(t)
    this.conflictTimers.set(
      repoPath,
      setTimeout(() => {
        this.conflictTimers.delete(repoPath)
        void this.scanConflicts(repoPath).catch((e) => log("conflict scan failed", String(e)))
      }, delay),
    )
  }

  /** Sessions whose files count for conflicts, grouped by the checkout they edit. */
  checkouts(repoPath: string): { path: string; baseRef: string | null; sessions: SessionInfo[]; live: number }[] {
    const all: SessionInfo[] = []
    for (const r of this.runtimes.values()) {
      const i = r.info
      // Review worktrees are detached snapshots and never merge; logins have no code.
      if (i.repoPath !== repoPath || (i.kind !== "task" && i.kind !== "shell") || !existsSync(i.worktreePath)) continue
      if (roleOf(i) === "research") continue
      all.push(this.view(r))
    }
    for (const i of this.external.values()) {
      if (i.repoPath === repoPath && i.status !== "idle" && existsSync(i.worktreePath)) all.push(i)
    }
    const groups: { path: string; baseRef: string | null; sessions: SessionInfo[]; live: number }[] = []
    for (const s of all) {
      let g = groups.find((x) => samePath(x.path, s.worktreePath))
      if (!g) groups.push((g = { path: s.worktreePath, baseRef: s.baseRef, sessions: [], live: 0 }))
      g.sessions.push(s)
      if (LIVE_STATUSES.includes(s.status)) g.live++
      if (!g.baseRef && s.baseRef) g.baseRef = s.baseRef
    }
    return groups
  }

  setChanged(id: string, changed: Record<string, unknown>) {
    const rt = this.runtimes.get(id)
    if (rt) return this.setMeta(rt, { changed })
    const ext = this.external.get(id)
    if (ext) {
      const next = { ...ext, meta: { ...ext.meta, changed } }
      this.external.set(id, next)
      this.emit("session.updated", next)
    }
  }

  async scanConflicts(repoPath: string): Promise<ConflictReport> {
    const groups = this.checkouts(repoPath)
    const report: ConflictReport = { repoPath, scannedAt: Date.now(), overlaps: [], shared: [], conflicts: [], baseConflicts: [], errors: [] }
    // Two live agents in one checkout edit the same files on disk with no isolation at all.
    for (const g of groups) {
      const live = g.sessions.filter((s) => LIVE_STATUSES.includes(s.status))
      if (live.length > 1) report.shared.push({ path: g.path, sessions: live.map((s) => s.id) })
    }
    const snaps = new Map<string, { commit: string; files: Set<string>; sessions: string[] }>()
    for (const g of groups) {
      const ids = g.sessions.map((s) => s.id)
      const key = ids[0]!
      try {
        const snap = await G.snapshot(g.path, `refs/arco/snapshots/${key}`)
        const base = g.baseRef ? await G.mergeBase(g.path, g.baseRef, snap.commit) : snap.head
        const files = base ? await G.changedFiles(g.path, base, snap.commit) : []
        snaps.set(key, { commit: snap.commit, files: new Set(files.map((f) => f.path)), sessions: ids })
        const plus = files.reduce((n, f) => n + (f.additions ?? 0), 0)
        const minus = files.reduce((n, f) => n + (f.deletions ?? 0), 0)
        for (const id of ids) this.setChanged(id, { files: files.length, plus, minus, at: Date.now() })
        if (g.baseRef && files.length) {
          const tip = await G.resolveRef(repoPath, g.baseRef)
          if (tip) {
            const m = await G.predictMerge(repoPath, snap.commit, tip)
            if (!m.clean) for (const id of ids) report.baseConflicts.push({ session: id, baseRef: g.baseRef, files: m.files })
          }
        }
      } catch (e) {
        report.errors.push({ session: key, message: (e as Error).message })
      }
    }
    const byFile = new Map<string, string[]>()
    for (const [key, s] of snaps) for (const f of s.files) byFile.set(f, [...(byFile.get(f) ?? []), key])
    const multi = [...byFile].filter(([, keys]) => keys.length > 1)
    report.overlaps = multi.map(([p, keys]) => ({ path: p, sessions: keys.flatMap((k) => snaps.get(k)!.sessions) }))
    const pairs = new Set<string>()
    for (const [, keys] of multi) for (let i = 0; i < keys.length; i++) for (let j = i + 1; j < keys.length; j++) pairs.add(`${keys[i]}|${keys[j]}`)
    for (const key of pairs) {
      const [a, b] = key.split("|") as [string, string]
      try {
        const m = await G.predictMerge(repoPath, snaps.get(a)!.commit, snaps.get(b)!.commit)
        if (!m.clean) for (const sa of snaps.get(a)!.sessions) for (const sb of snaps.get(b)!.sessions) report.conflicts.push({ a: sa, b: sb, files: m.files })
      } catch (e) {
        report.errors.push({ session: a, message: (e as Error).message })
      }
    }
    this.conflicts.set(repoPath, report)
    this.emit("conflicts.updated", report)
    return report
  }

  // ---------------------------------------------------------------- request handlers

  handlers: Record<string, Handler> = {
    hello: (conn, p) => {
      conn.client = String(p.client ?? "unknown")
      return { version: VERSION, pid: process.pid, startedAt: this.startedAt }
    },
    "daemon.info": () => ({
      version: VERSION,
      pid: process.pid,
      startedAt: this.startedAt,
      socket: socketPath(),
      home: paths.home,
      sessions: this.runtimes.size,
      live: [...this.runtimes.values()].filter((r) => r.pty && !r.pty.exited).length,
      clients: this.conns.size,
      pty: ptyBackend(),
      colorsKnown: Boolean(this.colors),
      awake: { held: Boolean(this.awake.hold), how: this.awake.hold?.how ?? null, error: this.awake.error },
    }),
    // The user's terminal colours, so agents that ask for them get them (merged with what's known).
    "colors.set": (_c, p) => {
      const next = parseColors(p)
      if (!next) throw new ArcoError("invalid_arguments", "No colours given: send palette, foreground or background as #rrggbb.")
      this.colors = mergeColors(this.colors, next)
      try {
        writeFileSync(colorsFile(), JSON.stringify(this.colors) + "\n")
      } catch {}
      return { colors: this.colors }
    },
    "daemon.stop": (_c, p) => ({
      result: { stopping: true },
      __after: () => setTimeout(() => this.shutdown(Boolean(p?.restart)), 50),
    }),
    subscribe: (conn) => {
      conn.subscribed = true
      return { sessions: this.allSessions(), conflicts: [...this.conflicts.values()] }
    },
    hook: (_c, p) => {
      this.onHook(p)
      return { ok: true }
    },
    ...sessionsHandlers(this),
    ...projectsHandlers(this),
    ...workHandlers(this),
    ...accountsHandlers(this),
    ...skillsHandlers(this),
  }

  /**
   * Where skills go: the machine's, or the project of the repository `cwd` is in (its checkout's
   * root, so a worktree's skills are its own).
   */
  async skillScope(p: { global?: boolean; cwd?: string | null }): Promise<ScopeRef> {
    const claudeProfiles = this.store
      .listAccounts()
      .filter((a) => a.provider === "claude" && a.profileDir)
      .map((a) => ({ account: a.id, dir: a.profileDir! }))
    if (p.global) return { scope: "global", root: null, claudeProfiles }
    const root = p.cwd ? await G.worktreeRoot(p.cwd).catch(() => null) : null
    if (!root) throw new ArcoError("not_in_project", `${p.cwd ?? "Here"} isn't in a git repository, where a project's skills live. --global works with the machine's skills.`, "arco skills ls --global")
    return { scope: "project", root, claudeProfiles }
  }

  /** Reads the catalogs if they never were (a first search), and waits for a reading under way. */
  async catalogsRead() {
    if (this.refreshing) await this.refreshing.catch(() => {})
    if (!readIndex().refreshedAt) await this.refreshSkills(false)
  }

  refreshSkills(force: boolean) {
    const run = refreshCatalogs({ force }).finally(() => {
      if (this.refreshing === run) this.refreshing = null
    })
    this.refreshing = run
    return run
  }

  /**
   * Once a day, the catalogs are read again (only once the user has used them: nobody else's daemon
   * fetches anything). With [skills] scout = "weekly", each saved project gets a scout a week.
   */
  modelsRefreshedAt = 0
  async skillsTick() {
    if (this.stopping) return
    // The model list, at most daily: models added since this release.
    if (Date.now() - this.modelsRefreshedAt > 23 * 3_600_000) {
      this.modelsRefreshedAt = Date.now()
      await refreshModelManifest().catch((e) => log("model list refresh failed", String((e as Error).message)))
    }
    const cfg = loadUserConfig().skills
    const index = readIndex()
    if (cfg.refresh && catalogsExist() && (!index.refreshedAt || Date.now() - index.refreshedAt > 23 * 3_600_000) && !this.refreshing) {
      await this.refreshSkills(false).catch((e) => log("skills refresh failed", String(e)))
    }
    if (cfg.scout === "weekly") {
      const last = (readIndex() as any).scouts ?? {}
      for (const pr of this.store.listProjects()) {
        if (Date.now() - Number(last[pr.path] ?? 0) < 7 * 24 * 3_600_000) continue
        await this.scoutSkills(pr.path, {}).catch((e) => log(`scout for ${pr.path} not started`, String((e as Error).message)))
      }
    }
  }

  /**
   * A read-only research agent that looks for skills and plugins for a project: what it's built
   * with, what it has, and what to recommend (with the command to add each), as its final message.
   * Its agent and model come from the research profile; Claude without a model there runs on haiku.
   */
  async scoutSkills(cwd: string, opts: { agent?: AgentKind; model?: string }): Promise<SessionInfo> {
    const project = await this.skillScope({ cwd })
    const root = project.root!
    const signals = detectStack(root)
    const mine = listSkills(project).map((s) => s.name)
    const machine = listSkills(await this.skillScope({ global: true })).map((s) => s.name)
    const task = resolveTask("research", { agent: opts.agent, model: opts.model })
    const model = opts.model ?? task.model ?? (task.agent === "claude" ? "haiku" : undefined)
    const prompt = [
      `Find agent skills and plugins that would make coding agents better at this project (${path.basename(root)}).`,
      "",
      `What it's built with: ${signals.map((s) => `${s.topic} (${s.why})`).join(", ") || "nothing arco recognised; look at its files"}.`,
      `Skills it already has: ${mine.join(", ") || "none"}. On this machine: ${machine.join(", ") || "none"}.`,
      `Catalogs arco already reads: ${catalogList().map((c) => c.source).join(", ")}.`,
      "",
      "1. Search the web (skills.sh, GitHub, the vendors' docs) for Agent Skills (SKILL.md folders) and agent plugins (Claude Code, Codex, Antigravity, Grok) that fit this stack. Prefer official ones from the companies behind each technology, then widely used ones.",
      "2. Check that each one exists (its repository and SKILL.md or plugin manifest) and isn't one it already has.",
      "3. Don't install or change anything.",
      "",
      "End with at most 10 recommendations, best first, one per line: the skill or plugin, why it fits this project, and the command to add it (arco skills add <owner/repo> --skill <name>, or the agent's plugin install command).",
    ].join("\n")
    const s = await this.createSession(
      { agent: opts.agent, taskType: "research", model, cwd: root, worktree: false, title: `scout skills for ${path.basename(root)}`, prompt },
      { meta: { role: "research", scout: true, askedAt: Date.now() } },
    )
    const index = readIndex() as any
    index.scouts = { ...(index.scouts ?? {}), [root]: Date.now() }
    writeIndex(index)
    return s
  }

  /** The scopes a check or update covers: --global, --project, or both (the project when in one). */
  async skillScopes(p: any): Promise<ScopeRef[]> {
    if (p?.global) return [await this.skillScope({ global: true })]
    if (p?.project) return [await this.skillScope({ cwd: p?.cwd })]
    const project = await this.skillScope({ cwd: p?.cwd }).catch(() => null)
    return [...(project ? [project] : []), await this.skillScope({ global: true })]
  }

  /** Where an agent keeps plugins: its own login, and each arco account's profile on it. */
  pluginHomes(agent: PluginAgent): Home[] {
    const homes: Home[] = [{ account: null, env: {} }]
    for (const a of this.store.listAccounts()) if (a.provider === agent && a.profileDir) homes.push({ account: a.id, env: accountEnv(a) })
    return homes
  }

  pluginAgents(asked: string[] | null): PluginAgent[] {
    if (!asked?.length) return PLUGIN_AGENTS
    const bad = asked.filter((a) => !PLUGIN_AGENTS.includes(a as PluginAgent))
    if (bad.length) throw new ArcoError("invalid_arguments", `--agent takes ${PLUGIN_AGENTS.join(", ")} for plugins (not ${bad.join(", ")}).`)
    return asked as PluginAgent[]
  }

  /** The plugin to install from a source: its only one, or the one named. */
  pickPlugin(info: { source: string; plugins: string[] }, asked: string | null, spec: string): string {
    if (!info.plugins.length) throw new ArcoError("no_plugins", `${info.source} has no plugin manifest (.claude-plugin/, .agents/plugins/, plugin.json, .grok-plugin/).`)
    if (asked) {
      if (!info.plugins.includes(asked)) throw new ArcoError("not_found", `${info.source} has no plugin ${asked}. It has: ${info.plugins.join(", ")}.`)
      return asked
    }
    if (info.plugins.length > 1) throw new ArcoError("choose_plugin", `${info.source} has ${info.plugins.length} plugins: ${info.plugins.join(", ")}. Name one with --plugin.`, `arco plugins add ${spec} --plugin ${info.plugins[0]}`)
    return info.plugins[0]!
  }

  /**
   * Installs a plugin for the agents asked (else every installed one it has a manifest for), in each
   * of their homes. For a project, Claude Code's own login gets it in the project's settings too.
   * With `missingOnly`, homes that have it already are left alone.
   */
  async installPlugins(info: Awaited<ReturnType<typeof inspectPluginSource>>, plugin: string, asked: string[] | null, project: boolean, cwd: string, missingOnly = false): Promise<PluginResult[]> {
    const installed = await detectAgents()
    const results: PluginResult[] = []
    for (const agent of this.pluginAgents(asked)) {
      if (!info.agents[agent]) {
        if (asked?.length) results.push({ agent, account: null, ok: false, detail: `${info.source} has no plugin manifest for it` })
        continue
      }
      if (!installed[agent].installed) {
        if (asked?.length) results.push({ agent, account: null, ok: false, detail: "not installed here" })
        continue
      }
      for (const h of this.pluginHomes(agent)) {
        if (missingOnly) {
          const have = await listPlugins(agent, h, cwd)
          if (have.plugins?.some((x) => x.id === plugin || x.id.split("@")[0] === plugin)) continue
        }
        results.push(await installPlugin(agent, h, info, plugin, project && agent === "claude" && !h.account ? "project" : "user", cwd))
      }
    }
    return results
  }

  /** Codex accounts: one by id or label, or all of them. */
  codexAccounts(id?: string | null) {
    const all = this.store.listAccounts().filter((a) => a.provider === "codex")
    if (!id) return all
    const a = all.find((x) => x.id === id || x.label === id)
    if (!a) throw new ArcoError("not_found", `No Codex account ${id}.`, "arco account ls")
    return [a]
  }

  /** Claude accounts whose settings get global hooks: one by id, or all of them. */
  claudeAccounts(id?: string | null) {
    const all = this.store.listAccounts().filter((a) => a.provider === "claude")
    if (!id) return all
    const a = all.find((x) => x.id === id || x.label === id)
    if (!a) throw new ArcoError("not_found", `No Claude account ${id}.`, "arco account ls")
    return [a]
  }

  allSessions(): SessionInfo[] {
    return [...[...this.runtimes.values()].map((r) => this.view(r)), ...this.external.values()].sort((a, b) => b.createdAt - a.createdAt)
  }

  /** restart: a new daemon follows at once, so clients wait for it instead of going away. */
  shutdown(restart = false) {
    if (this.stopping) return
    this.stopping = true
    log(restart ? "shutting down to restart" : "shutting down")
    // Before any session ends, so attached views know their sessions' exits are the daemon's.
    for (const c of this.conns) this.send(c, { t: "evt", event: "daemon.stopping", data: { restart } })
    if (this.watchTimer) clearInterval(this.watchTimer)
    if (this.limitTimer) clearTimeout(this.limitTimer)
    if (this.noticeTimer) clearTimeout(this.noticeTimer)
    if (this.prTimer) clearInterval(this.prTimer)
    if (this.scheduleTimer) clearInterval(this.scheduleTimer)
    if (this.awake.release) clearTimeout(this.awake.release)
    this.awake.hold?.release()
    this.awake.hold = null
    this.watcher?.close()
    for (const rt of this.runtimes.values()) {
      // As it is before its process goes: the next daemon continues it from here.
      if (LIVE_STATUSES.includes(rt.info.status)) {
        const continuation: Continuation = { from: rt.info.status, attention: rt.info.attention, inSetup: rt.phase === "setup", at: Date.now(), cause: "stopped" }
        rt.info.meta = { ...rt.info.meta, continuation }
        this.store.updateSession(rt.info.id, { status: "detached", pid: null, attention: null, meta: rt.info.meta })
        this.store.addEvent(rt.info.id, "detached", { reason: "daemon stopped" })
      }
      if (rt.pty && !rt.pty.exited) rt.pty.kill(true)
    }
    this.persistActivity()
    this.releaseGrokSetup(true)
    if (this.persistTimer) clearInterval(this.persistTimer)
    if (this.skillsTimer) clearInterval(this.skillsTimer)
    this.server?.close()
    rmSync(paths.pidFile, { force: true })
    setTimeout(() => process.exit(0), 300)
  }
}

export async function runDaemon() {
  const d = new Daemon()
  await d.start()
  process.on("SIGINT", () => d.shutdown())
  process.on("SIGTERM", () => d.shutdown())
  return d
}

export { PROVIDERS }
