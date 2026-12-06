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
import { existsSync, mkdirSync, statSync, writeFileSync, rmSync } from "node:fs"
import { Store } from "./store.ts"
import { ensureDir, paths, socketPath } from "./paths.ts"
import { ArcoError, encodeJson, FRAME_DATA, FrameDecoder, type Message, type Request } from "./protocol.ts"
import { VERSION } from "./version.ts"
import { isCompiled } from "./release.ts"
import { cleanupMovedAside } from "./update.ts"
import { Mirror, ptyBackend } from "./pty.ts"
import { mergeColors, parseColors, ReplyGate, type TerminalColors } from "./replies.ts"
import { adapterFor } from "./adapters.ts"
import { ensureDefaultAccounts, PROVIDERS } from "./accounts.ts"
import * as G from "./git.ts"
import { loadRepoConfig, loadUserConfig, sessionPref } from "./config.ts"
import { noticeKind, type Notice } from "./notify.ts"
import { holdAwake, type AwakeHold } from "./awake.ts"
import { recordTurn } from "./turns.ts"
import { nameTask } from "./naming.ts"
import { PipelineEngine } from "./pipeline.ts"
import { AgentWatcher } from "./watch.ts"
import { sessionsHandlers } from "./daemon/handlers/sessions.ts"
import { projectsHandlers } from "./daemon/handlers/projects.ts"
import { workHandlers } from "./daemon/handlers/work.ts"
import { accountsHandlers } from "./daemon/handlers/accounts.ts"
import { skillsHandlers } from "./daemon/handlers/skills.ts"
import {
  LIVE_STATUSES,
  type AccountStatus,
  type ConflictReport,
  type ProjectRepo,
  type SessionInfo,
  type TurnFailure,
  type UsageInfo,
} from "./types.ts"
import {
  type Conn,
  type Channel,
  type Runtime,
  type Continuation,
  type Handler,
  ACTIVE,
  CONTINUE_PROMPT,
  AWAKE_GRACE_MS,
  PR_POLL_MS,
  SCHEDULE_TICK_MS,
  CONTINUE_LIMIT,
  CONTINUE_WINDOW_MS,
  log,
  colorsFile,
  loadColors,
  readTail,
} from "./daemon/shared.ts"
import { watchTick } from "./daemon/watching.ts"
import { wakeSnoozed } from "./daemon/cleanup.ts"
import { watchPrs } from "./daemon/prs.ts"
import { runSchedules } from "./daemon/schedules.ts"
import { scheduleLimitResume } from "./daemon/limits.ts"
import { notice } from "./daemon/notices.ts"
import { createSession, scheduleProbe } from "./daemon/processes.ts"
import { loadGatewayKeys } from "./daemon/accounts.ts"
import { launch, scheduleDrain } from "./daemon/queue.ts"
import { applyReview, inject, startReview } from "./daemon/review.ts"
import { cancelRetry, onHook, releaseGrokSetup } from "./daemon/hooks.ts"
import { skillsTick } from "./daemon/skills.ts"

export class Daemon {
  readonly store = new Store()
  pipelines = new PipelineEngine({
    startTask: (run, step, agent, prompt) =>
      createSession(this, {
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
      const rv = await startReview(this, { id: authorId, agent: step.agent ?? "auto", model: step.model, accountId: step.account ?? null })
      const rt = this.runtimes.get(rv.id)
      if (rt) this.setMeta(rt, { pipeline: { run: run.id, step: step.id } })
      return rv
    },
    applyReview: async (reviewId) => void (await applyReview(this, reviewId)),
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
    await loadGatewayKeys(this)
    this.restoreSessions()
    releaseGrokSetup(this)
    this.pipelines.load()
    const watchCfg = loadUserConfig().watch
    if (watchCfg.enabled && process.env.ARCO_WATCH !== "0") {
      this.watchExternal = watchCfg.external && process.env.ARCO_WATCH !== "managed"
      this.watcher = new AgentWatcher({ windowMs: watchCfg.windowHours * 3_600_000 })
      this.watchTimer = setInterval(() => void watchTick(this), 3000)
      setTimeout(() => void watchTick(this), 200)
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
      wakeSnoozed(this)
    }, 2000)
    this.skillsTimer = setInterval(() => void skillsTick(this), 3_600_000)
    this.prTimer = setInterval(() => void watchPrs(this), PR_POLL_MS)
    this.scheduleTimer = setInterval(() => void runSchedules(this).catch((e) => log("schedules", String((e as Error).message))), SCHEDULE_TICK_MS)
    setTimeout(() => void skillsTick(this), 90_000)
    // Executables an update moved aside (Windows can't replace a running one) go once nothing runs them.
    if (isCompiled()) cleanupMovedAside()
    log(`arcod ${VERSION} listening on ${sock} (pid ${process.pid})`)
    // Only once it answers: agents starting again never hold up the clients waiting for it.
    this.continueSessions()
    scheduleLimitResume(this)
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
    scheduleDrain(this)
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
        launch(this, rt, { resume: false, setup: own ? cfg.worktree.setup : null, warm: own && !info.meta.warmed ? cfg.worktree.warm : [] })
      } else launch(this, rt, { resume: info.agent !== "shell", setup: null, warm: [] })
      if (turn) void this.continueTurn(rt)
    }
  }

  /** Asks an agent whose turn a restart cut short to go on, once it's back at its prompt. */
  async continueTurn(rt: Runtime) {
    if (!(await this.untilReady(rt))) return
    try {
      await inject(this, rt, CONTINUE_PROMPT, true)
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

  limitTimer: ReturnType<typeof setTimeout> | null = null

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
      cancelRetry(this, rt)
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
    scheduleProbe(this, rt)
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
      cancelRetry(this, rt)
      const meta = p.meta ?? rt.info.meta
      if (meta.turnFailed) p = { ...p, meta: { ...meta, turnFailed: null } }
      if (rt.info.attention === "error" && p.attention === undefined) p = { ...p, attention: null }
    }
    Object.assign(rt.info, p, { updatedAt: Date.now() })
    this.store.updateSession(rt.info.id, { ...p, updatedAt: rt.info.updatedAt })
    if (event) this.store.addEvent(rt.info.id, event, p)
    this.emit("session.updated", this.view(rt))
    // A slot on this account just freed up.
    if (wasActive && p.status && !ACTIVE.includes(p.status)) scheduleDrain(this)
    if (p.status !== undefined || p.attention !== undefined || p.meta) {
      const kind = noticeKind(before, rt.info)
      if (kind) notice(this, rt, kind)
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

  // ---------------------------------------------------------------- watching pull requests

  prTimer: ReturnType<typeof setInterval> | null = null
  prPolling = false
  ghLogin: { at: number; login: string | null } | null = null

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

  drainTimer: ReturnType<typeof setTimeout> | null = null

  // ---- projects

  repoScans = new Map<string, { at: number; repos: ProjectRepo[] }>()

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
      onHook(this, p)
      return { ok: true }
    },
    ...sessionsHandlers(this),
    ...projectsHandlers(this),
    ...workHandlers(this),
    ...accountsHandlers(this),
    ...skillsHandlers(this),
  }

  /**
   * Once a day, the catalogs are read again (only once the user has used them: nobody else's daemon
   * fetches anything). With [skills] scout = "weekly", each saved project gets a scout a week.
   */
  modelsRefreshedAt = 0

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
    releaseGrokSetup(this, true)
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
