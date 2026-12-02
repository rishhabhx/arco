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
import { existsSync, mkdirSync, openSync, readSync, closeSync, statSync, writeFileSync, appendFileSync, rmSync } from "node:fs"
import { Store } from "./store.ts"
import { ensureDir, paths, selfCommand, socketPath } from "./paths.ts"
import { ArcoError, encodeData, encodeJson, FRAME_DATA, FrameDecoder, type Message, type Request } from "./protocol.ts"
import { Mirror, PtyProcess } from "./pty.ts"
import { adapterFor, detectAgents, newAgentSessionId, resolveArgv } from "./adapters.ts"
import { accountEnv, addAccount, defaultAccountId, ensureDefaultAccounts, loginArgv, PROVIDERS, resolveAccount } from "./accounts.ts"
import * as G from "./git.ts"
import { loadRepoConfig, loadUserConfig } from "./config.ts"
import { feedbackPrompt, pickReviewer, readReview, reviewPrompt } from "./review.ts"
import {
  LIVE_STATUSES,
  type AccountProvider,
  type AgentKind,
  type ConflictReport,
  type CreateSessionParams,
  type SessionInfo,
} from "./types.ts"

export const VERSION = "0.0.1"

interface Conn {
  socket: net.Socket
  decoder: FrameDecoder
  channels: Map<number, Channel>
  subscribed: boolean
  client: string
}

interface Channel {
  id: number
  conn: Conn
  rt: Runtime
  interactive: boolean
  cols: number
  rows: number
  claimedAt: number
  /** Live output buffered while the attach snapshot is in flight. */
  pending: Uint8Array[] | null
}

interface Runtime {
  info: SessionInfo
  mirror: Mirror
  pty: PtyProcess | null
  channels: Set<Channel>
  stopRequested: boolean
  phase: "setup" | "agent" | null
  resumed: boolean
  /** Command to run instead of the adapter's (login flows). */
  argvOverride: string[] | null
  idleTimer: ReturnType<typeof setTimeout> | null
  activityDirty: boolean
}

type Handler = (conn: Conn, params: any) => Promise<unknown> | unknown

const enc = new TextEncoder()

function log(...args: unknown[]) {
  const line = `[${new Date().toISOString()}] ${args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ")}\n`
  try {
    appendFileSync(paths.daemonLog, line)
  } catch {}
  if (process.env.ARCO_DAEMON_FOREGROUND) process.stderr.write(line)
}

function shortId(): string {
  return Math.random().toString(36).slice(2, 8)
}

export class Daemon {
  readonly store = new Store()
  private runtimes = new Map<string, Runtime>()
  private conns = new Set<Conn>()
  private server: net.Server | null = null
  private nextChannel = 1
  private startedAt = Date.now()
  private conflicts = new Map<string, ConflictReport>()
  private conflictTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private persistTimer: ReturnType<typeof setInterval> | null = null
  private stopping = false

  async start() {
    ensureDir(paths.logs)
    if (process.platform !== "win32") mkdirSync(paths.home, { recursive: true, mode: 0o700 })
    ensureDefaultAccounts(this.store)
    this.restoreSessions()

    const sock = socketPath()
    if (process.platform !== "win32" && existsSync(sock)) rmSync(sock, { force: true })
    this.server = net.createServer((s) => this.onConnection(s))
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject)
      this.server!.listen(sock, () => resolve())
    })
    writeFileSync(paths.pidFile, String(process.pid))
    this.persistTimer = setInterval(() => this.persistActivity(), 2000)
    log(`arcod ${VERSION} listening on ${sock} (pid ${process.pid})`)
  }

  /** Sessions from a previous daemon: processes are gone, so mark them detached and restore the last screen. */
  private restoreSessions() {
    for (const info of this.store.listSessions()) {
      const mirror = new Mirror(info.cols, info.rows)
      const logFile = path.join(paths.sessionDir(info.id), "output.log")
      const tail = readTail(logFile, 256 * 1024)
      if (tail) mirror.write(tail)
      if (LIVE_STATUSES.includes(info.status)) {
        info.status = "detached"
        info.pid = null
        info.attention = null
        this.store.updateSession(info.id, { status: "detached", pid: null, attention: null })
        this.store.addEvent(info.id, "detached", { reason: "daemon restarted" })
      }
      const note = info.status === "detached" ? "process ended when arco restarted; resume to continue" : `session ${info.status}`
      mirror.write(`\r\n\x1b[0m\x1b[2m[arco] ${note}\x1b[0m\r\n`)
      this.runtimes.set(info.id, this.newRuntime(info, mirror))
    }
  }

  private newRuntime(info: SessionInfo, mirror = new Mirror(info.cols, info.rows)): Runtime {
    return {
      info,
      mirror,
      pty: null,
      channels: new Set(),
      stopRequested: false,
      phase: null,
      resumed: false,
      argvOverride: null,
      idleTimer: null,
      activityDirty: false,
    }
  }

  // ---------------------------------------------------------------- connections

  private onConnection(socket: net.Socket) {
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

  private send(conn: Conn, msg: Message) {
    if (!conn.socket.destroyed) conn.socket.write(encodeJson(msg))
  }

  private emit(event: string, data: unknown) {
    for (const c of this.conns) if (c.subscribed) this.send(c, { t: "evt", event, data })
  }

  private async onRequest(conn: Conn, req: Request) {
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

  private onInput(conn: Conn, channelId: number, data: Uint8Array) {
    const ch = conn.channels.get(channelId)
    if (!ch || !ch.interactive) return
    const rt = ch.rt
    if (!rt.pty || rt.pty.exited) return
    this.claim(ch)
    rt.pty.write(data)
    // A submitted line means the agent is about to work (prompt sent, permission answered).
    if (data.includes(13) && rt.info.status === "waiting" && adapterFor(rt.info.agent).statusSource !== "none") {
      this.patch(rt, { status: "working", attention: null })
    }
  }

  // ---------------------------------------------------------------- sessions: state

  private view(rt: Runtime): SessionInfo {
    let attached = 0
    for (const ch of rt.channels) if (ch.interactive) attached++
    return { ...rt.info, attached }
  }

  private patch(rt: Runtime, p: Partial<SessionInfo>, event?: string) {
    Object.assign(rt.info, p, { updatedAt: Date.now() })
    this.store.updateSession(rt.info.id, { ...p, updatedAt: rt.info.updatedAt })
    if (event) this.store.addEvent(rt.info.id, event, p)
    this.emit("session.updated", this.view(rt))
  }

  private setMeta(rt: Runtime, meta: Record<string, unknown>) {
    this.patch(rt, { meta: { ...rt.info.meta, ...meta } })
  }

  private persistActivity() {
    for (const rt of this.runtimes.values()) {
      if (rt.activityDirty) {
        rt.activityDirty = false
        this.store.updateSession(rt.info.id, { lastActivityAt: rt.info.lastActivityAt })
      }
    }
  }

  private rt(id: string): Runtime {
    const rt = this.runtimes.get(id) ?? [...this.runtimes.values()].find((r) => r.info.id.startsWith(id))
    if (!rt) throw new ArcoError("not_found", `No session ${id}.`, "arco ls")
    return rt
  }

  private busyByAccount(): Map<string, number> {
    const m = new Map<string, number>()
    for (const rt of this.runtimes.values()) {
      if (rt.info.accountId && LIVE_STATUSES.includes(rt.info.status)) m.set(rt.info.accountId, (m.get(rt.info.accountId) ?? 0) + 1)
    }
    return m
  }

  // ---------------------------------------------------------------- sessions: processes

  private async createSession(p: CreateSessionParams, opts: { argv?: string[] } = {}): Promise<SessionInfo> {
    const agent = p.agent
    const adapter = adapterFor(agent)
    const cwd = path.resolve(p.cwd)
    if (!existsSync(cwd)) throw new ArcoError("not_found", `Directory ${cwd} does not exist.`)
    const repoRoot = await G.mainRepoRoot(cwd)
    const wantWorktree = p.worktree ?? (repoRoot !== null && agent !== "shell")
    if (wantWorktree && !repoRoot) throw new ArcoError("not_a_repo", `${cwd} is not inside a git repository, so arco can't create a worktree.`, "git init")

    const account = resolveAccount(this.store, agent, p.accountId, this.busyByAccount())
    let id = shortId()
    while (this.runtimes.has(id)) id = shortId()
    const title = (p.title || p.prompt?.split("\n")[0] || `${adapter.label} session`).slice(0, 80)
    const cols = p.cols ?? 120
    const rows = p.rows ?? 32

    let worktreePath = (await G.worktreeRoot(cwd)) ?? cwd
    let branch = repoRoot ? await G.currentBranch(worktreePath) : null
    let baseRef: string | null = p.baseRef ?? null
    const meta: Record<string, unknown> = { statusSource: adapter.statusSource }
    const repoCfg = loadRepoConfig(repoRoot)
    if (wantWorktree && repoRoot) {
      const location = repoCfg.worktree.location ?? loadUserConfig().worktree.location
      const wt = await G.createWorktree({ repoRoot, slug: G.slugify(title), sessionId: id, baseRef: p.baseRef, location })
      worktreePath = wt.path
      branch = wt.branch
      baseRef = wt.baseRef
      meta.ownsWorktree = true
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
      agentSessionId: null,
      pid: null,
      exitCode: null,
      prompt: p.prompt ?? null,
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

    const setup = wantWorktree ? repoCfg.worktree.setup : null
    if (setup) this.runSetup(rt, setup)
    else this.spawnAgent(rt, false)
    return this.view(rt)
  }

  private runSetup(rt: Runtime, command: string) {
    rt.phase = "setup"
    rt.mirror.write(`\x1b[2m[arco] setup: ${command}\x1b[0m\r\n`)
    const argv = process.platform === "win32" ? ["cmd.exe", "/d", "/c", command] : ["/bin/sh", "-lc", command]
    this.startPty(rt, argv, {})
    this.setMeta(rt, { phase: "setup" })
  }

  private spawnAgent(rt: Runtime, resume: boolean) {
    const info = rt.info
    const adapter = adapterFor(info.agent)
    const account = info.accountId ? this.store.getAccount(info.accountId) : null
    const sessionDir = ensureDir(paths.sessionDir(info.id))
    const assignId = !resume && !rt.argvOverride && adapter.preassignsId ? newAgentSessionId(info.agent) : null
    let argv: string[]
    let env: Record<string, string> = {}
    if (rt.argvOverride) argv = rt.argvOverride
    else {
      const spec = adapter.launch({
        sessionId: info.id,
        sessionDir,
        cwd: info.worktreePath,
        prompt: info.prompt,
        resumeId: resume ? info.agentSessionId : null,
        newAgentSessionId: assignId,
        account,
        selfArgv: selfCommand(),
      })
      for (const f of spec.files) writeFileSync(f.path, f.content)
      argv = spec.argv
      env = spec.env
    }
    rt.phase = "agent"
    rt.stopRequested = false
    rt.resumed = resume
    const ok = this.startPty(rt, argv, { ...accountEnv(account), ...env })
    if (ok) {
      const p: Partial<SessionInfo> = { status: "starting", attention: null, exitCode: null, meta: { ...info.meta, phase: null } }
      if (assignId) p.agentSessionId = assignId
      this.patch(rt, p, resume ? "resumed" : "started")
    }
  }

  private startPty(rt: Runtime, argv: string[], env: Record<string, string>): boolean {
    let resolved: string[]
    try {
      resolved = resolveArgv(argv)
    } catch (e) {
      rt.mirror.write(`\r\n\x1b[31m[arco] ${(e as Error).message}\x1b[0m\r\n`)
      this.patch(rt, { status: "failed", meta: { ...rt.info.meta, error: (e as Error).message } }, "spawn_failed")
      return false
    }
    const info = rt.info
    try {
      rt.pty = new PtyProcess(rt.mirror, {
        argv: resolved,
        cwd: info.worktreePath,
        env: { ...env, ARCO_SESSION_ID: info.id, ARCO_SOCKET: socketPath(), ARCO_HOME: paths.home },
        cols: info.cols,
        rows: info.rows,
        logFile: path.join(ensureDir(paths.sessionDir(info.id)), "output.log"),
        onData: (d) => this.onOutput(rt, d),
        onExit: (code) => this.onExit(rt, code),
      })
    } catch (e) {
      rt.mirror.write(`\r\n\x1b[31m[arco] could not start ${resolved[0]}: ${(e as Error).message}\x1b[0m\r\n`)
      this.patch(rt, { status: "failed" }, "spawn_failed")
      return false
    }
    this.patch(rt, { pid: rt.pty.pid })
    log(`session ${info.id}: started pid ${rt.pty.pid}: ${resolved.join(" ")}`)
    return true
  }

  private onOutput(rt: Runtime, data: Uint8Array) {
    for (const ch of rt.channels) {
      if (ch.pending) ch.pending.push(data)
      else if (!ch.conn.socket.destroyed) ch.conn.socket.write(encodeData(ch.id, data))
    }
    rt.info.lastActivityAt = Date.now()
    rt.activityDirty = true
    if (rt.phase !== "agent") return

    const source = adapterFor(rt.info.agent).statusSource
    if (rt.info.status === "starting") {
      // First sign of life. With an initial prompt the agent starts working right away;
      // otherwise it sits at its input box. Hooks refine this from here on.
      if (source === "none") this.patch(rt, { status: "waiting" })
      else if (source !== "activity") this.patch(rt, { status: rt.info.prompt && !rt.resumed ? "working" : "waiting" })
    }
    if (source === "activity") {
      if (rt.info.status !== "working") this.patch(rt, { status: "working" })
      if (rt.idleTimer) clearTimeout(rt.idleTimer)
      rt.idleTimer = setTimeout(() => {
        if (rt.info.status === "working" && rt.pty && !rt.pty.exited) this.patch(rt, { status: "waiting" })
      }, 2500)
    }
  }

  private onExit(rt: Runtime, code: number) {
    rt.pty = null
    if (rt.idleTimer) clearTimeout(rt.idleTimer)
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
    for (const ch of rt.channels) this.send(ch.conn, { t: "evt", event: "session.exit", data: { id: rt.info.id, channel: ch.id, code } })
    log(`session ${rt.info.id}: exited ${code}`)
    if (rt.info.kind === "review") this.checkReview(rt)
  }

  // ---------------------------------------------------------------- attach + size policy

  private owner(rt: Runtime): Channel | null {
    let best: Channel | null = null
    for (const ch of rt.channels) if (ch.interactive && ch.claimedAt > 0 && (!best || ch.claimedAt > best.claimedAt)) best = ch
    return best
  }

  private applySize(rt: Runtime) {
    const o = this.owner(rt)
    if (!o) return
    const cols = Math.max(2, Math.min(1000, Math.floor(o.cols)))
    const rows = Math.max(2, Math.min(500, Math.floor(o.rows)))
    if (cols === rt.info.cols && rows === rt.info.rows) return
    rt.mirror.resize(cols, rows)
    rt.pty?.resize(cols, rows)
    this.patch(rt, { cols, rows })
  }

  private claim(ch: Channel) {
    const before = this.owner(ch.rt)
    ch.claimedAt = Date.now()
    if (before !== ch) this.applySize(ch.rt)
  }

  private dropChannel(ch: Channel) {
    ch.conn.channels.delete(ch.id)
    const rt = ch.rt
    const wasOwner = this.owner(rt) === ch
    rt.channels.delete(ch)
    if (wasOwner) this.applySize(rt)
    this.emit("session.updated", this.view(rt))
  }

  // ---------------------------------------------------------------- hooks from agents

  private onHook(p: { sessionId: string; agent: string; event: string; payload: any }) {
    const rt = this.runtimes.get(p.sessionId)
    if (!rt) return
    const pl = p.payload ?? {}
    this.store.addEvent(rt.info.id, `hook:${p.agent}:${p.event}`, summarizePayload(pl))
    if (p.agent === "claude") {
      switch (p.event) {
        case "SessionStart":
          this.patch(rt, { agentSessionId: pl.session_id ?? rt.info.agentSessionId, meta: { ...rt.info.meta, transcriptPath: pl.transcript_path ?? null } })
          break
        case "UserPromptSubmit":
          this.patch(rt, { status: "working", attention: null })
          break
        case "Stop":
          this.patch(rt, { status: "waiting", attention: null, meta: { ...rt.info.meta, lastTurnAt: Date.now() } })
          this.afterTurn(rt)
          break
        case "Notification": {
          const msg = String(pl.message ?? "")
          this.patch(rt, { status: "waiting", attention: /permission|approve/i.test(msg) ? "permission" : "input", meta: { ...rt.info.meta, lastNotification: msg } })
          break
        }
      }
    } else if (p.agent === "codex") {
      const type = String(pl.type ?? "")
      const threadId = pl["thread-id"] ?? pl.thread_id ?? null
      if (/approval|permission/i.test(type)) this.patch(rt, { status: "waiting", attention: "permission" })
      else {
        this.patch(rt, {
          status: "waiting",
          attention: null,
          agentSessionId: threadId ?? rt.info.agentSessionId,
          meta: { ...rt.info.meta, lastMessage: pl["last-assistant-message"] ?? null, lastTurnAt: Date.now() },
        })
        this.afterTurn(rt)
      }
    }
  }

  private afterTurn(rt: Runtime) {
    if (rt.info.repoPath) this.scheduleConflictScan(rt.info.repoPath)
    if (rt.info.kind === "review") this.checkReview(rt)
  }

  // ---------------------------------------------------------------- review + coordination

  private async startReview(p: { id: string; agent?: AgentKind | "auto"; accountId?: string | null; autoApply?: boolean }) {
    const author = this.rt(p.id)
    const a = author.info
    if (!a.repoPath) throw new ArcoError("not_a_repo", "Only sessions inside a git repository can be reviewed.")
    const snap = await G.snapshot(a.worktreePath, `refs/arco/snapshots/${a.id}`)
    const base = (a.baseRef && (await G.mergeBase(a.worktreePath, a.baseRef, snap.commit))) ?? snap.head ?? snap.commit
    const installed = Object.entries(await detectAgents())
      .filter(([k, v]) => v.installed && k !== "shell")
      .map(([k]) => k as AgentKind)
    const cfg = loadRepoConfig(a.repoPath)
    const requested = p.agent && p.agent !== "auto" ? p.agent : cfg.review.agent !== "auto" ? cfg.review.agent : null
    const agent = requested ?? pickReviewer(a.agent, installed)
    const account = resolveAccount(this.store, agent, p.accountId ?? "auto", this.busyByAccount(), a.accountId ? [a.accountId] : [])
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
      meta: { statusSource: adapterFor(agent).statusSource, ownsWorktree: true, reviewOf: a.id, snapshot: snap.commit, round },
    }
    this.store.insertSession(info)
    this.store.addEvent(a.id, "review_requested", { reviewer: id, agent, round })
    const rt = this.newRuntime(info)
    this.runtimes.set(id, rt)
    this.setMeta(author, { reviewRounds: round, latestReview: id, autoApply: p.autoApply ?? author.info.meta.autoApply ?? false })
    this.spawnAgent(rt, false)
    return this.view(rt)
  }

  private checkReview(rt: Runtime) {
    if (rt.info.meta.reviewReady) return
    const review = readReview(rt.info.worktreePath)
    if (!review) return
    this.patch(rt, { done: true, meta: { ...rt.info.meta, reviewReady: true, verdict: review.verdict } }, "review_ready")
    const authorId = rt.info.parentId
    const author = authorId ? this.runtimes.get(authorId) : undefined
    if (!author) return
    this.setMeta(author, { reviewVerdict: review.verdict, reviewReadyId: rt.info.id })
    if (author.info.meta.autoApply && review.verdict === "changes_requested") {
      const rounds = (author.info.meta.reviewRounds as number) ?? 1
      if (rounds <= ((author.info.meta.maxReviewRounds as number) ?? 2)) void this.applyReview(rt.info.id).catch((e) => log("auto apply failed", String(e)))
    }
  }

  private async applyReview(reviewId: string) {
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
  private async inject(rt: Runtime, text: string, submit: boolean) {
    if (!rt.pty || rt.pty.exited) throw new ArcoError("not_running", `Session ${rt.info.id} is not running.`, `arco resume ${rt.info.id}`)
    const body = text.replace(/\r?\n/g, "\r")
    if (rt.mirror.bracketedPaste) rt.pty.write(`\x1b[200~${text}\x1b[201~`)
    else rt.pty.write(body)
    if (submit) {
      await Bun.sleep(150)
      rt.pty.write("\r")
    }
  }

  // ---------------------------------------------------------------- conflicts

  private scheduleConflictScan(repoPath: string, delay = 1500) {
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

  async scanConflicts(repoPath: string): Promise<ConflictReport> {
    // Every session with its own branch counts; review worktrees are detached snapshots and never merge.
    const candidates = [...this.runtimes.values()].filter(
      (r) =>
        r.info.repoPath === repoPath &&
        (r.info.kind === "task" || r.info.kind === "shell") &&
        r.info.meta.ownsWorktree &&
        r.info.branch &&
        existsSync(r.info.worktreePath),
    )
    const report: ConflictReport = { repoPath, scannedAt: Date.now(), overlaps: [], conflicts: [], baseConflicts: [], errors: [] }
    const snaps = new Map<string, { commit: string; files: Set<string> }>()
    for (const r of candidates) {
      try {
        const snap = await G.snapshot(r.info.worktreePath, `refs/arco/snapshots/${r.info.id}`)
        const base = r.info.baseRef ? await G.mergeBase(r.info.worktreePath, r.info.baseRef, snap.commit) : snap.head
        const files = base ? await G.changedFiles(r.info.worktreePath, base, snap.commit) : []
        snaps.set(r.info.id, { commit: snap.commit, files: new Set(files.map((f) => f.path)) })
        const plus = files.reduce((n, f) => n + (f.additions ?? 0), 0)
        const minus = files.reduce((n, f) => n + (f.deletions ?? 0), 0)
        this.setMeta(r, { changed: { files: files.length, plus, minus, at: Date.now() } })
        if (r.info.baseRef && files.length) {
          const tip = await G.resolveRef(repoPath, r.info.baseRef)
          if (tip) {
            const m = await G.predictMerge(repoPath, snap.commit, tip)
            if (!m.clean) report.baseConflicts.push({ session: r.info.id, baseRef: r.info.baseRef, files: m.files })
          }
        }
      } catch (e) {
        report.errors.push({ session: r.info.id, message: (e as Error).message })
      }
    }
    const byFile = new Map<string, string[]>()
    for (const [id, s] of snaps) for (const f of s.files) byFile.set(f, [...(byFile.get(f) ?? []), id])
    report.overlaps = [...byFile].filter(([, ids]) => ids.length > 1).map(([p, sessions]) => ({ path: p, sessions }))
    const pairs = new Set<string>()
    for (const o of report.overlaps) for (let i = 0; i < o.sessions.length; i++) for (let j = i + 1; j < o.sessions.length; j++) pairs.add(`${o.sessions[i]}|${o.sessions[j]}`)
    for (const key of pairs) {
      const [a, b] = key.split("|") as [string, string]
      try {
        const m = await G.predictMerge(repoPath, snaps.get(a)!.commit, snaps.get(b)!.commit)
        if (!m.clean) report.conflicts.push({ a, b, files: m.files })
      } catch (e) {
        report.errors.push({ session: a, message: (e as Error).message })
      }
    }
    this.conflicts.set(repoPath, report)
    this.emit("conflicts.updated", report)
    return report
  }

  // ---------------------------------------------------------------- request handlers

  private handlers: Record<string, Handler> = {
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
    }),
    "daemon.stop": () => ({
      result: { stopping: true },
      __after: () => setTimeout(() => this.shutdown(), 50),
    }),
    subscribe: (conn) => {
      conn.subscribed = true
      return { sessions: [...this.runtimes.values()].map((r) => this.view(r)), conflicts: [...this.conflicts.values()] }
    },
    "session.list": () => [...this.runtimes.values()].map((r) => this.view(r)).sort((a, b) => b.createdAt - a.createdAt),
    "session.get": (_c, p) => this.view(this.rt(p.id)),
    "session.create": (_c, p: CreateSessionParams) => this.createSession(p),
    "session.attach": async (conn, p) => {
      const rt = this.rt(p.id)
      const ch: Channel = {
        id: this.nextChannel++,
        conn,
        rt,
        interactive: p.interactive !== false,
        cols: p.cols ?? rt.info.cols,
        rows: p.rows ?? rt.info.rows,
        claimedAt: 0,
        pending: [],
      }
      conn.channels.set(ch.id, ch)
      rt.channels.add(ch)
      if (ch.interactive && (p.claim !== false || !this.owner(rt))) ch.claimedAt = Date.now()
      this.applySize(rt)
      const snap = await rt.mirror.snapshot()
      return {
        result: { channel: ch.id, session: this.view(rt) },
        __after: () => {
          if (conn.socket.destroyed) return
          conn.socket.write(encodeData(ch.id, enc.encode("\x1b[0m\x1b[H\x1b[2J" + snap)))
          for (const d of ch.pending ?? []) conn.socket.write(encodeData(ch.id, d))
          ch.pending = null
          this.emit("session.updated", this.view(rt))
        },
      }
    },
    "session.detach": (conn, p) => {
      const ch = conn.channels.get(p.channel)
      if (ch) this.dropChannel(ch)
      return { ok: true }
    },
    "session.resize": (conn, p) => {
      const ch = conn.channels.get(p.channel)
      if (!ch) return { ok: false }
      ch.cols = p.cols
      ch.rows = p.rows
      if (p.claim) ch.claimedAt = Date.now()
      if (this.owner(ch.rt) === ch) this.applySize(ch.rt)
      return { ok: true, cols: ch.rt.info.cols, rows: ch.rt.info.rows }
    },
    "session.claim": (conn, p) => {
      const ch = conn.channels.get(p.channel)
      if (ch) {
        if (p.cols) ch.cols = p.cols
        if (p.rows) ch.rows = p.rows
        ch.claimedAt = Date.now()
        this.applySize(ch.rt)
      }
      return { ok: true }
    },
    "session.send": async (_c, p) => {
      await this.inject(this.rt(p.id), String(p.text ?? ""), p.submit !== false)
      return { ok: true }
    },
    "session.stop": (_c, p) => {
      const rt = this.rt(p.id)
      rt.stopRequested = true
      rt.pty?.kill(Boolean(p.force))
      if (!rt.pty) this.patch(rt, { status: "stopped" })
      return { ok: true }
    },
    "session.resume": (_c, p) => {
      const rt = this.rt(p.id)
      if (rt.pty && !rt.pty.exited) return this.view(rt)
      const adapter = adapterFor(rt.info.agent)
      if (!existsSync(rt.info.worktreePath)) throw new ArcoError("not_found", `Worktree ${rt.info.worktreePath} no longer exists.`)
      if (!adapter.canResume(rt.info)) {
        throw new ArcoError("not_resumable", `arco never learned ${adapter.label}'s session id for ${rt.info.id}, so it can't resume it.`, `arco new --agent ${rt.info.agent}`)
      }
      rt.mirror.write(`\x1b[2m[arco] resuming…\x1b[0m\r\n`)
      this.spawnAgent(rt, rt.info.agent !== "shell")
      return this.view(rt)
    },
    "session.done": (_c, p) => {
      const rt = this.rt(p.id)
      const done = p.done !== false
      this.patch(rt, { done, meta: { ...rt.info.meta, summary: p.summary ?? rt.info.meta.summary ?? null } }, done ? "done" : "reopened")
      if (done && rt.info.meta.autoReview && rt.info.kind === "task") void this.startReview({ id: rt.info.id, autoApply: true }).catch((e) => log("auto review failed", String(e)))
      if (rt.info.repoPath) this.scheduleConflictScan(rt.info.repoPath, 0)
      return this.view(rt)
    },
    "session.update": (_c, p) => {
      const rt = this.rt(p.id)
      const patch: Partial<SessionInfo> = {}
      if (typeof p.title === "string") patch.title = p.title.slice(0, 80)
      if (p.meta && typeof p.meta === "object") patch.meta = { ...rt.info.meta, ...p.meta }
      this.patch(rt, patch)
      return this.view(rt)
    },
    "session.remove": async (_c, p) => {
      const rt = this.rt(p.id)
      rt.stopRequested = true
      rt.pty?.kill(true)
      for (const ch of [...rt.channels]) {
        this.send(ch.conn, { t: "evt", event: "session.exit", data: { id: rt.info.id, channel: ch.id, code: null } })
        this.dropChannel(ch)
      }
      if (p.worktree !== false && rt.info.meta.ownsWorktree && rt.info.repoPath) {
        await Bun.sleep(300)
        await G.removeWorktree(rt.info.repoPath, rt.info.worktreePath, { deleteBranch: p.deleteBranch ? rt.info.branch : null })
        await G.git(["update-ref", "-d", `refs/arco/snapshots/${rt.info.id}`], { cwd: rt.info.repoPath, allowFail: true })
      }
      rt.mirror.dispose()
      this.runtimes.delete(rt.info.id)
      this.store.deleteSession(rt.info.id)
      rmSync(paths.sessionDir(rt.info.id), { recursive: true, force: true })
      this.emit("session.removed", { id: rt.info.id })
      return { ok: true }
    },
    "session.diff": async (_c, p) => {
      const rt = this.rt(p.id)
      const info = rt.info
      if (!info.repoPath) throw new ArcoError("not_a_repo", "This session is not in a git repository.")
      const snap = await G.snapshot(info.worktreePath, `refs/arco/snapshots/${info.id}`)
      const base = (info.baseRef && (await G.mergeBase(info.worktreePath, info.baseRef, snap.commit))) ?? snap.head
      if (!base) return { base: null, files: [], patch: "", truncated: false }
      const files = await G.changedFiles(info.worktreePath, base, snap.commit)
      const { patch, truncated } = await G.diffPatch(info.worktreePath, base, snap.commit, p.file)
      const plus = files.reduce((n, f) => n + (f.additions ?? 0), 0)
      const minus = files.reduce((n, f) => n + (f.deletions ?? 0), 0)
      this.setMeta(rt, { changed: { files: files.length, plus, minus, at: Date.now() } })
      return { base, snapshot: snap.commit, files, patch, truncated }
    },
    "session.events": (_c, p) => this.store.listEvents(this.rt(p.id).info.id, p.limit ?? 200),
    "session.screen": async (_c, p) => {
      const rt = this.rt(p.id)
      await rt.mirror.snapshot(0)
      return { text: rt.mirror.screenText() }
    },
    "session.review": (_c, p) => this.startReview(p),
    "review.apply": (_c, p) => this.applyReview(p.id),
    "conflicts.scan": async (_c, p) => {
      const repos = p.repoPath ? [path.resolve(p.repoPath)] : [...new Set([...this.runtimes.values()].map((r) => r.info.repoPath).filter(Boolean) as string[])]
      const out: ConflictReport[] = []
      for (const r of repos) out.push(await this.scanConflicts(r))
      return out
    },
    "account.list": () => {
      const busy = this.busyByAccount()
      return this.store.listAccounts().map((a) => ({ ...a, running: busy.get(a.id) ?? 0 }))
    },
    "account.add": (_c, p) => addAccount(this.store, p.provider, p.label, { inherit: p.inherit }),
    "account.remove": (_c, p) => {
      const a = this.store.getAccount(p.id)
      if (!a) throw new ArcoError("not_found", `No account ${p.id}.`, "arco account ls")
      if (a.profileDir === null) throw new ArcoError("invalid_arguments", "The default account is your normal login; arco can't remove it.")
      this.store.deleteAccount(a.id)
      if (p.deleteProfile && a.profileDir) rmSync(a.profileDir, { recursive: true, force: true })
      return { ok: true }
    },
    "account.default": (_c, p) => {
      const a = this.store.getAccount(p.id)
      if (!a) throw new ArcoError("not_found", `No account ${p.id}.`, "arco account ls")
      this.store.setDefaultAccount(a.provider, a.id)
      return { ok: true }
    },
    "account.login": async (_c, p) => {
      const a = this.store.getAccount(p.id) ?? this.store.getAccount(defaultAccountId(p.id as AccountProvider))
      if (!a) throw new ArcoError("not_found", `No account ${p.id}.`, "arco account ls")
      return this.createSession(
        { agent: a.provider, cwd: p.cwd ?? paths.home, worktree: false, title: `login ${a.id}`, accountId: a.id, kind: "login" },
        { argv: loginArgv(a.provider) },
      )
    },
    "agents.detect": () => detectAgents(),
    hook: (_c, p) => {
      this.onHook(p)
      return { ok: true }
    },
  }

  shutdown() {
    if (this.stopping) return
    this.stopping = true
    log("shutting down")
    for (const rt of this.runtimes.values()) {
      if (rt.pty && !rt.pty.exited) rt.pty.kill(true)
      if (LIVE_STATUSES.includes(rt.info.status)) {
        this.store.updateSession(rt.info.id, { status: "detached", pid: null, attention: null })
        this.store.addEvent(rt.info.id, "detached", { reason: "daemon stopped" })
      }
    }
    this.persistActivity()
    if (this.persistTimer) clearInterval(this.persistTimer)
    this.server?.close()
    rmSync(paths.pidFile, { force: true })
    setTimeout(() => process.exit(0), 300)
  }
}

function readTail(file: string, bytes: number): Uint8Array | null {
  if (!existsSync(file)) return null
  try {
    const size = statSync(file).size
    const len = Math.min(size, bytes)
    const fd = openSync(file, "r")
    const buf = new Uint8Array(len)
    readSync(fd, buf, 0, len, size - len)
    closeSync(fd)
    return buf
  } catch {
    return null
  }
}

function summarizePayload(pl: any) {
  if (!pl || typeof pl !== "object") return {}
  const out: Record<string, unknown> = {}
  for (const k of ["session_id", "hook_event_name", "message", "type", "thread-id", "notification_type", "stop_hook_active"]) if (k in pl) out[k] = pl[k]
  return out
}

export async function runDaemon() {
  const d = new Daemon()
  await d.start()
  process.on("SIGINT", () => d.shutdown())
  process.on("SIGTERM", () => d.shutdown())
  return d
}

export { PROVIDERS }
