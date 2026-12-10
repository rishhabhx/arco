/**
 * arcod: the local daemon that owns every agent process.
 *
 * agents run in PTYs owned by this process, not by the TUI, so closing the dashboard or a terminal
 * never kills an agent. any number of clients can attach to a session at once (the TUI's embedded
 * pane, several external terminals); they all see the same screen. the PTY size follows the client
 * that most recently typed or claimed focus.
 *
 * this file holds the daemon's lifecycle, its connections and the sessions' state. each request a
 * client can make is answered in daemon/handlers/<area>.ts; the rest of the work is in
 * daemon/<area>.ts, as functions that take the daemon (`notice(d, rt, kind)`). daemon's members are
 * open to those modules and used by nothing else.
 */
import net from "node:net"
import { existsSync, mkdirSync, statSync, writeFileSync, rmSync } from "node:fs"
import { Store } from "./platform/store.ts"
import { ensureDir, paths, socketPath } from "./platform/paths.ts"
import { ArcoError, FRAME_DATA, FrameDecoder, type Message, PROTOCOL_VERSION, type Request } from "./protocol.ts"
import { VERSION } from "./version.ts"
import { isCompiled } from "./platform/release.ts"
import { cleanupMovedAside } from "./platform/update.ts"
import { Mirror, ptyBackend } from "./terminal/pty.ts"
import { mergeColors, parseColors, ReplyGate, type TerminalColors } from "./terminal/replies.ts"
import { adapterFor } from "./agents/adapters.ts"
import { ensureDefaultAccounts, PROVIDERS } from "./accounts/accounts.ts"
import { loadUserConfig } from "./platform/config.ts"
import { noticeKind, type Notice } from "./platform/notify.ts"
import type { AwakeHold } from "./platform/awake.ts"
import { recordTurn } from "./records/turns.ts"
import { PipelineEngine } from "./coordination/pipeline.ts"
import { AgentWatcher } from "./records/watch.ts"
import { sessionsHandlers } from "./daemon/handlers/sessions.ts"
import { changesHandlers } from "./daemon/handlers/changes.ts"
import { projectsHandlers } from "./daemon/handlers/projects.ts"
import { workHandlers } from "./daemon/handlers/work.ts"
import { accountsHandlers } from "./daemon/handlers/accounts.ts"
import type { ProbeState } from "./daemon/probes.ts"
import { skillsHandlers } from "./daemon/handlers/skills.ts"
import { agentHandlers } from "./daemon/handlers/agent.ts"
import { chatHandlers } from "./daemon/handlers/chat.ts"
import { remoteHandlers, startListening } from "./daemon/handlers/remote.ts"
import { Devices } from "./remote/devices.ts"
import type { RelayLink } from "./remote/relay.ts"
import { PushSubscriptions, type Vapid } from "./remote/push.ts"
import { refusal } from "./remote/scopes.ts"
import { sendMessage } from "./daemon/flow.ts"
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
  type ConnSocket,
  type Principal,
  type Channel,
  type Runtime,
  type Continuation,
  type Handler,
  ACTIVE,
  PR_POLL_MS,
  SCHEDULE_TICK_MS,
  log,
  colorsFile,
  loadColors,
} from "./daemon/shared.ts"
import { watchTick } from "./daemon/watching.ts"
import { Forgotten } from "./daemon/forgotten.ts"
import { repoParts } from "./coordination/workspace.ts"
import { wakeSnoozed } from "./daemon/cleanup.ts"
import { watchPrs } from "./daemon/prs.ts"
import { runSchedules } from "./daemon/schedules.ts"
import { scheduleLimitResume } from "./daemon/limits.ts"
import { notice } from "./daemon/notices.ts"
import { agentUpdate } from "./daemon/orchestrator.ts"
import { createSession, scheduleProbe } from "./daemon/processes.ts"
import { loadGatewayKeys } from "./daemon/accounts.ts"
import { scheduleDrain } from "./daemon/queue.ts"
import { applyReview, startReview } from "./daemon/review.ts"
import { cancelRetry, onHook, releaseGrokSetup } from "./daemon/hooks.ts"
import { skillsTick } from "./daemon/skills.ts"
import { continueSessions, restoreSessions } from "./daemon/restore.ts"
import { updateAwake } from "./daemon/awake.ts"

export class Daemon {
  readonly store = new Store()
  readonly devices = new Devices(this.store.db)
  /** where paired browsers take notifications (web push). */
  readonly push = new PushSubscriptions(this.store.db)
  /** this host's VAPID key, read or made the first time it's needed. */
  vapid: Promise<Vapid> | null = null
  /** the listener for paired devices (arco serve), when it runs. */
  remote: { stop(closeActive?: boolean): void; port: number; hostname: string } | null = null
  remoteError: string | null = null
  /** the relay this host is reached through, when one is set (remote.relay). */
  relay: RelayLink | null = null
  pipelines: PipelineEngine = new PipelineEngine({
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
      const rv = await startReview(this, {
        id: authorId,
        agent: step.agent ?? "auto",
        model: step.model,
        accountId: step.account ?? null,
      })
      const rt = this.runtimes.get(rv.id)
      if (rt) this.setMeta(rt, { pipeline: { run: run.id, step: step.id } })
      return rv
    },
    applyReview: async (reviewId) => void (await applyReview(this, reviewId)),
    merge: async (id, strategy) =>
      (await this.handlers["session.merge"]!(null as any, { id, strategy })) as {
        status: string
        target?: string
        files?: string[]
      },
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
  /** who each account is signed in as, asked at most every 2 minutes (or when asked to refresh). */
  accountStatuses = new Map<string, { at: number; value: Promise<AccountStatus> }>()
  /** what each account's agent said about it when asked directly: email, plan, limits, models (daemon/probes.ts). */
  probes = new Map<string, ProbeState>()
  /** gateway accounts' keys, read from where they're kept as the daemon starts and kept here after. */
  gatewayKeys = new Map<string, string>()
  /** accounts an agent hit the plan's limit on: when, and when it resets if the agent said (accounts.ts). */
  limitedAccounts = new Map<string, { hitAt: number; resetAt: number | null }>()
  /** the user's terminal colours, as a dashboard or attached terminal last reported them. */
  colors: TerminalColors | null = loadColors()
  /** agents arco did not start, keyed by their arco id. derived from disk, never persisted. */
  external = new Map<string, SessionInfo>()
  /** conversations not to list again as agents arco didn't start (daemon/forgotten.ts). */
  forgotten = new Forgotten()
  watcher: AgentWatcher | null = null
  watchTimer: ReturnType<typeof setInterval> | null = null
  /** about hourly: reads the skill catalogs again once a day (and scouts, when the user asked for it). */
  skillsTimer: ReturnType<typeof setInterval> | null = null
  refreshing: Promise<unknown> | null = null
  watching = false
  watchExternal = true
  repoCache = new Map<
    string,
    { at: number; repoPath: string | null; root: string | null; branch: string | null; baseRef: string | null }
  >()

  async start() {
    ensureDir(paths.logs)
    if (process.platform !== "win32") mkdirSync(paths.home, { recursive: true, mode: 0o700 })
    ensureDefaultAccounts(this.store)
    await loadGatewayKeys(this)
    restoreSessions(this)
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
      // also picks up keepAwake changed in the settings.
      updateAwake(this)
      wakeSnoozed(this)
    }, 2000)
    this.skillsTimer = setInterval(() => void skillsTick(this), 3_600_000)
    this.prTimer = setInterval(() => void watchPrs(this), PR_POLL_MS)
    this.scheduleTimer = setInterval(
      () => void runSchedules(this).catch((e) => log("schedules", String((e as Error).message))),
      SCHEDULE_TICK_MS,
    )
    setTimeout(() => void skillsTick(this), 90_000)
    // executables an update moved aside (Windows can't replace a running one) go once nothing runs them.
    if (isCompiled()) cleanupMovedAside()
    log(`arcod ${VERSION} listening on ${sock} (pid ${process.pid})`)
    if (this.config().remote.enabled) startListening(this)
    // only once it answers: agents starting again never hold up the clients waiting for it.
    continueSessions(this)
    scheduleLimitResume(this)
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
      promptAnsweredAt: 0,
      codexHooks: false,
      codexEndedTurns: [],
      codexAskedTurns: [],
      pendingLaunch: null,
      setupRest: [],
      restart: null,
      delivering: false,
      deliverMissed: false,
      chat: null,
    }
  }

  /** any session by id: arco's own, or one seen on disk. */
  infoOf(id: string): SessionInfo {
    const ext = this.external.get(id) ?? [...this.external.values()].find((s) => s.id.startsWith(id))
    if (ext) return ext
    return this.view(this.rt(id))
  }

  // ---------------------------------------------------------------- connections

  onConnection(socket: net.Socket) {
    const conn = this.addConn(socket, { kind: "local" })
    socket.on("data", (chunk: Buffer) =>
      this.onBytes(conn, new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)),
    )
    socket.on("close", () => this.closeConn(conn))
    socket.on("error", () => this.closeConn(conn))
  }

  addConn(socket: ConnSocket, principal: Principal): Conn {
    const conn: Conn = {
      socket,
      decoder: new FrameDecoder(),
      channels: new Map(),
      subscribed: false,
      client: "unknown",
      principal,
      behind: false,
      held: new Map(),
    }
    this.conns.add(conn)
    return conn
  }

  onBytes(conn: Conn, bytes: Uint8Array) {
    let frames: ReturnType<FrameDecoder["push"]>
    try {
      frames = conn.decoder.push(bytes)
    } catch (e) {
      log("protocol error", String(e))
      conn.socket.destroy()
      return
    }
    for (const f of frames) {
      if (f.type === FRAME_DATA) this.onInput(conn, f.channel, f.data)
      else if (f.msg.t === "req") void this.onRequest(conn, f.msg)
    }
  }

  closeConn(conn: Conn) {
    if (!this.conns.has(conn)) return
    this.conns.delete(conn)
    for (const ch of conn.channels.values()) this.dropChannel(ch)
  }

  /** what a connection's principal may do: everything locally, its scopes as a device, nothing before signing in. */
  refused(conn: Conn, method: string, params: Record<string, unknown>): string | null {
    const p = conn.principal
    if (p.kind === "local") return null
    if (p.kind === "pending")
      return method === "auth" ? null : "Sign in first: this connection hasn't answered the host's challenge."
    const why = refusal(method, p.scopes)
    if (why) return why
    // typing into an agent's terminal, or taking its size, is the terminal scope's.
    const typing =
      (method === "session.attach" && params.interactive) ||
      method === "session.claim" ||
      (method === "session.resize" && params.claim)
    if (typing && !p.scopes.includes("terminal"))
      return "This device can't type into terminals: it needs the terminal scope. It can watch them."
    if (!p.scopes.includes("terminal")) {
      // a plain shell is a terminal: running it, or writing to it, is the terminal scope's.
      if (method === "session.create" && params.agent === "shell")
        return "This device can't start a shell: it needs the terminal scope."
      if (method === "session.send") {
        const rt = typeof params.id === "string" ? this.runtimes.get(params.id) : undefined
        if (rt?.info.agent === "shell") return "This device can't write to a shell: it needs the terminal scope."
        // exact keys answer the prompt an agent waits on ("1⏎", esc); anything more is typing.
        if (typeof params.raw === "string" && !(rt?.info.status === "waiting" && params.raw.length <= MAX_ANSWER_KEYS))
          return "This device can only answer a prompt an agent is waiting on with a few keys: typing needs the terminal scope."
      }
    }
    return null
  }

  send(conn: Conn, msg: Message) {
    sendMessage(conn, msg)
  }

  emit(event: string, data: unknown) {
    for (const c of this.conns) if (c.subscribed) this.send(c, { t: "evt", event, data })
  }

  async onRequest(conn: Conn, req: Request) {
    const handler = (this.handlers as Record<string, Handler>)[req.method]
    try {
      if (!handler) throw new ArcoError("unknown_method", `Unknown method ${req.method}`)
      const why = this.refused(conn, req.method, (req.params ?? {}) as Record<string, unknown>)
      if (why) throw new ArcoError(conn.principal.kind === "pending" ? "unauthorized" : "forbidden", why)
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
        e instanceof ArcoError
          ? e.toBody()
          : { reason: (e as any)?.reason ?? "internal_error", message: (e as Error)?.message ?? String(e) }
      if (err.reason === "internal_error") log("handler error", req.method, (e as Error)?.stack ?? String(e))
      this.send(conn, { t: "res", id: req.id, ok: false, error: err })
    }
  }

  onInput(conn: Conn, channelId: number, data: Uint8Array) {
    const ch = conn.channels.get(channelId)
    if (!ch?.interactive) return
    if (
      conn.principal.kind !== "local" &&
      (conn.principal.kind !== "device" || !conn.principal.scopes.includes("terminal"))
    )
      return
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
    // someone is typing: arco won't type a retry into what they're writing.
    if (rt.retryTimer) {
      cancelRetry(rt)
      const failed = rt.info.meta.turnFailed as TurnFailure | null | undefined
      if (failed?.retryAt) this.patch(rt, { meta: { ...rt.info.meta, turnFailed: { ...failed, retryAt: null } } })
    }
    this.keysWhilePrompt(rt)
    // a submitted line means the agent is about to work (prompt sent, permission answered).
    if (data.includes(13) && rt.info.status === "waiting" && adapterFor(rt.info.agent).statusSource !== "none") {
      this.patch(rt, { status: "working", attention: null })
    }
  }

  /**
   * keys typed while a reported permission prompt is up answer the prompt they saw, even if it went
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
      // working again: a failed turn is behind it, and nothing needs retrying.
      cancelRetry(rt)
      const meta = p.meta ?? rt.info.meta
      if (meta.turnFailed) p = { ...p, meta: { ...meta, turnFailed: null } }
      if (rt.info.attention === "error" && p.attention === undefined) p = { ...p, attention: null }
    }
    // the session left that conversation for another (Claude Code's /clear, a chat moved to another agent): it's
    // still this session's, not an agent arco didn't start.
    if (p.agentSessionId !== undefined && rt.info.agentSessionId && p.agentSessionId !== rt.info.agentSessionId)
      this.forgotten.forget(rt.info.agentSessionId)
    Object.assign(rt.info, p, { updatedAt: Date.now() })
    this.store.updateSession(rt.info.id, { ...p, updatedAt: rt.info.updatedAt })
    if (event) this.store.addEvent(rt.info.id, event, p)
    this.emit("session.updated", this.view(rt))
    // a slot on this account just freed up.
    if (wasActive && p.status && !ACTIVE.includes(p.status)) scheduleDrain(this)
    if (p.status !== undefined || p.attention !== undefined || p.meta) {
      const kind = noticeKind(before, rt.info)
      if (kind) {
        notice(this, rt, kind)
        // the arco agent hears about sessions it started.
        agentUpdate(this, rt, kind)
      }
    }
    if (p.status && p.status !== before.status) updateAwake(this)
  }

  cfg = { at: 0, mtime: -1, value: null as ReturnType<typeof loadUserConfig> | null }
  /**
   * the user's config, read again when config.toml changes (a setting just saved applies at once)
   * or every two seconds at most: changes of state ask for it often.
   */
  config() {
    let mtime = 0
    try {
      mtime = statSync(paths.config).mtimeMs
    } catch {}
    if (!this.cfg.value || mtime !== this.cfg.mtime || Date.now() - this.cfg.at > 2000)
      this.cfg = { at: Date.now(), mtime, value: loadUserConfig() }
    return this.cfg.value!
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

  turnChains = new Map<string, Promise<unknown>>()

  /**
   * takes the session's next checkpoint (turn 0 when it has none), one at a time per session.
   * the number it got, or null for a session that has none (no repository, a shell).
   */
  checkpoint(rt: Runtime, note?: string): Promise<number | null> {
    const i = rt.info
    const parts = repoParts(i)
    if (!parts.length || i.kind === "shell" || i.kind === "login" || i.kind === "external") return Promise.resolve(null)
    const next = (this.turnChains.get(i.id) ?? Promise.resolve()).then(async () => {
      if (!existsSync(i.worktreePath) || !this.runtimes.has(i.id)) return null
      const last = rt.info.meta.lastTurn
      const n = typeof last === "number" ? last + 1 : 0
      // in each repository at once (a task across several), so turn n is the same moment in all.
      for (const part of parts) if (existsSync(part.worktreePath)) await recordTurn(part.worktreePath, i.id, n)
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

  // ---------------------------------------------------------------- what the daemon's modules keep

  /** notices waiting to go out, and when each was last sent (daemon/notices.ts). */
  notices: Notice[] = []
  noticeTimer: ReturnType<typeof setTimeout> | null = null
  lastNotice = new Map<string, number>()

  /** pull requests being watched (daemon/prs.ts). */
  prTimer: ReturnType<typeof setInterval> | null = null
  prPolling = false
  ghLogin: { at: number; login: string | null } | null = null

  /** schedules (daemon/schedules.ts). */
  scheduleTimer: ReturnType<typeof setInterval> | null = null
  scheduling = false

  /** keeping the computer awake (daemon/awake.ts). */
  awake: {
    hold: AwakeHold | null
    release: ReturnType<typeof setTimeout> | null
    error: string | null
    failedAt: number
  } = { hold: null, release: null, error: null, failedAt: 0 }

  /** the per-account queue (daemon/queue.ts). */
  drainTimer: ReturnType<typeof setTimeout> | null = null

  /** projects' repositories as last found (daemon/projects.ts). */
  repoScans = new Map<string, { at: number; repos: ProjectRepo[] }>()

  // ---------------------------------------------------------------- attach + size policy

  owner(rt: Runtime): Channel | null {
    let best: Channel | null = null
    for (const ch of rt.channels)
      if (ch.interactive && ch.claimedAt > 0 && (!best || ch.claimedAt > best.claimedAt)) best = ch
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

  handlers = {
    hello: (conn, p: { client?: string; pid?: number }) => {
      conn.client = String(p.client ?? "unknown")
      return { version: VERSION, protocol: PROTOCOL_VERSION, pid: process.pid, startedAt: this.startedAt }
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
    // the user's terminal colours, so agents that ask for them get them (merged with what's known).
    "colors.set": (_c, p: Partial<TerminalColors>) => {
      const next = parseColors(p)
      if (!next)
        throw new ArcoError("invalid_arguments", "No colours given: send palette, foreground or background as #rrggbb.")
      this.colors = mergeColors(this.colors, next)
      try {
        writeFileSync(colorsFile(), JSON.stringify(this.colors) + "\n")
      } catch {}
      return { colors: this.colors }
    },
    "daemon.stop": (_c, p: { restart?: boolean }) => ({
      result: { stopping: true },
      __after: () => setTimeout(() => this.shutdown(Boolean(p?.restart)), 50),
    }),
    subscribe: (conn) => {
      conn.subscribed = true
      return { sessions: this.allSessions(), conflicts: [...this.conflicts.values()] }
    },
    hook: (_c, p: Parameters<typeof onHook>[1]) => {
      onHook(this, p)
      return { ok: true }
    },
    ...sessionsHandlers(this),
    ...changesHandlers(this),
    ...projectsHandlers(this),
    ...workHandlers(this),
    ...accountsHandlers(this),
    ...skillsHandlers(this),
    ...agentHandlers(this),
    ...chatHandlers(this),
    ...remoteHandlers(this),
  } satisfies Record<string, Handler>

  /**
   * once a day, the catalogs are read again (only once the user has used them: nobody else's daemon
   * fetches anything). with [skills] scout = "weekly", each saved project gets a scout a week.
   */
  modelsRefreshedAt = 0

  allSessions(): SessionInfo[] {
    return [...[...this.runtimes.values()].map((r) => this.view(r)), ...this.external.values()].sort(
      (a, b) => b.createdAt - a.createdAt,
    )
  }

  /** restart: a new daemon follows at once, so clients wait for it instead of going away. */
  shutdown(restart = false) {
    if (this.stopping) return
    this.stopping = true
    log(restart ? "shutting down to restart" : "shutting down")
    // before any session ends, so attached views know their sessions' exits are the daemon's.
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
      // as it is before its process goes: the next daemon continues it from here.
      if (LIVE_STATUSES.includes(rt.info.status)) {
        const continuation: Continuation = {
          from: rt.info.status,
          attention: rt.info.attention,
          inSetup: rt.phase === "setup",
          at: Date.now(),
          cause: "stopped",
        }
        rt.info.meta = { ...rt.info.meta, continuation }
        this.store.updateSession(rt.info.id, { status: "detached", pid: null, attention: null, meta: rt.info.meta })
        this.store.addEvent(rt.info.id, "detached", { reason: "daemon stopped" })
      }
      if (rt.pty && !rt.pty.exited) rt.pty.kill(true)
      // a chat's agent goes too; its conversation goes on from its log and the agent's record next time.
      rt.chat?.stop()
    }
    this.persistActivity()
    releaseGrokSetup(this, true)
    if (this.persistTimer) clearInterval(this.persistTimer)
    if (this.skillsTimer) clearInterval(this.skillsTimer)
    this.server?.close()
    this.remote?.stop(true)
    this.relay?.stop()
    rmSync(paths.pidFile, { force: true })
    setTimeout(() => process.exit(0), 300)
  }
}

/** the most keys a device without the terminal scope may send at once, answering a prompt ("1⏎", "y", esc). */
const MAX_ANSWER_KEYS = 8

export async function runDaemon() {
  const d = new Daemon()
  // one stray failure outside a request (a callback, a promise nobody awaited) is logged with its stack, not the end
  // of every session this daemon runs.
  process.on("uncaughtException", (e) => log("uncaught", (e as Error)?.stack ?? String(e)))
  process.on("unhandledRejection", (e) => log("unhandled rejection", (e as Error)?.stack ?? String(e)))
  await d.start()
  process.on("SIGINT", () => d.shutdown())
  process.on("SIGTERM", () => d.shutdown())
  return d
}

export { PROVIDERS }
