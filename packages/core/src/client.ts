import net from "node:net"
import { existsSync, openSync } from "node:fs"
import { cleanInheritedEnv, daemonCommand, ensureDir, paths, socketPath } from "./platform/paths.ts"
import {
  ArcoError,
  encodeData,
  encodeJson,
  FRAME_DATA,
  FrameDecoder,
  type EventMsg,
  type Response,
} from "./protocol.ts"
import type { SessionInfo } from "./types.ts"
import type { Method, ParamsArg, Result } from "./api.ts"

type Pending = { resolve: (v: any) => void; reject: (e: any) => void }

/** what a client writes to and hears from: the local socket or pipe, or a WebSocket to a remote host. */
export interface Wire {
  write(bytes: Uint8Array): void
  end(): void
  listen(onData: (bytes: Uint8Array) => void, onEnd: () => void): void
}

export function socketWire(socket: net.Socket): Wire {
  return {
    write: (b) => void socket.write(b),
    end: () => void socket.end(),
    listen: (onData, onEnd) => {
      socket.on("data", (chunk: Buffer) => onData(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)))
      socket.on("close", onEnd)
      socket.on("error", onEnd)
    },
  }
}

export interface Attachment {
  channel: number
  session: SessionInfo
  /** the daemon answers the session's terminal queries; don't forward a terminal's own replies (ReplyFilter). */
  answersQueries: boolean
  write(data: Uint8Array | string): void
  resize(cols: number, rows: number, claim?: boolean): void
  claim(cols?: number, rows?: number): void
  detach(): Promise<void>
}

export class ArcoClient {
  private nextId = 1
  private pending = new Map<number, Pending>()
  private decoder = new FrameDecoder()
  private listeners = new Map<string, Set<(data: any) => void>>()
  private channelSinks = new Map<number, (data: Uint8Array) => void>()
  private earlyData = new Map<number, Uint8Array[]>()
  private closed = false
  onClose: (() => void) | null = null

  /** a client on a wire already connected (and, for a remote host, signed in). */
  constructor(private wire: Wire) {
    const onData = (bytes: Uint8Array) => {
      for (const f of this.decoder.push(bytes)) {
        if (f.type === FRAME_DATA) {
          const sink = this.channelSinks.get(f.channel)
          if (sink) sink(f.data)
          else this.earlyData.set(f.channel, [...(this.earlyData.get(f.channel) ?? []), f.data])
        } else if (f.msg.t === "res") this.onResponse(f.msg)
        else if (f.msg.t === "evt") this.onEvent(f.msg)
      }
    }
    const onEnd = () => {
      if (this.closed) return
      this.closed = true
      for (const p of this.pending.values())
        p.reject(new ArcoError("daemon_gone", "Lost connection to the arco daemon."))
      this.pending.clear()
      this.onClose?.()
    }
    wire.listen(onData, onEnd)
  }

  /**
   * a connection to the daemon: this machine's (started if it isn't running, unless autostart is false), or the
   * remote host named by `host` or ARCO_HOST, one added with arco hosts add (never started from here).
   */
  static async connect(
    opts: { autostart?: boolean; client?: string; timeoutMs?: number; host?: string } = {},
  ): Promise<ArcoClient> {
    const hostName = opts.host ?? process.env.ARCO_HOST
    if (hostName) {
      const { connectRemote } = await import("./remote/connect.ts")
      const c = await connectRemote(hostName, opts.timeoutMs)
      await c.request("hello", { client: opts.client ?? "cli", pid: process.pid })
      return c
    }
    const sock = socketPath()
    let socket = await tryConnect(sock)
    if (!socket && opts.autostart !== false) {
      startDaemonDetached()
      const deadline = Date.now() + (opts.timeoutMs ?? 8000)
      while (!socket && Date.now() < deadline) {
        await Bun.sleep(120)
        socket = await tryConnect(sock)
      }
    }
    if (!socket) {
      throw new ArcoError(
        "daemon_unavailable",
        opts.autostart === false
          ? "The arco daemon is not running."
          : `Could not start the arco daemon. See ${paths.daemonLog}.`,
        "arco daemon run",
      )
    }
    const c = new ArcoClient(socketWire(socket))
    await c.request("hello", { client: opts.client ?? "cli", pid: process.pid })
    return c
  }

  private onResponse(msg: Response) {
    const p = this.pending.get(msg.id)
    if (!p) return
    this.pending.delete(msg.id)
    if (msg.ok) p.resolve(msg.result)
    else p.reject(new ArcoError(msg.error.reason, msg.error.message, msg.error.next))
  }

  private onEvent(msg: EventMsg) {
    for (const fn of this.listeners.get(msg.event) ?? []) fn(msg.data)
    for (const fn of this.listeners.get("*") ?? []) fn(msg)
  }

  /** one request to the daemon, typed by what its handler takes and returns (api.ts). */
  request<M extends Method>(method: M, ...[params]: ParamsArg<M>): Promise<Result<M>> {
    if (this.closed) return Promise.reject(new ArcoError("daemon_gone", "Not connected to the arco daemon."))
    const id = this.nextId++
    return new Promise<Result<M>>((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.wire.write(encodeJson({ t: "req", id, method, params }))
    })
  }

  on(event: string, fn: (data: any) => void): () => void {
    const set = this.listeners.get(event) ?? new Set()
    set.add(fn)
    this.listeners.set(event, set)
    return () => set.delete(fn)
  }

  async attach(
    sessionId: string,
    opts: { cols: number; rows: number; interactive?: boolean; claim?: boolean; onData: (d: Uint8Array) => void },
  ): Promise<Attachment> {
    const res = await this.request("session.attach", {
      id: sessionId,
      cols: opts.cols,
      rows: opts.rows,
      interactive: opts.interactive,
      claim: opts.claim,
    })
    const channel = res.channel
    this.channelSinks.set(channel, opts.onData)
    for (const d of this.earlyData.get(channel) ?? []) opts.onData(d)
    this.earlyData.delete(channel)
    return {
      channel,
      session: res.session,
      answersQueries: Boolean(res.answersQueries),
      write: (data) => {
        if (!this.closed)
          this.wire.write(encodeData(channel, typeof data === "string" ? new TextEncoder().encode(data) : data))
      },
      resize: (cols, rows, claim) =>
        void this.request("session.resize", { channel, cols, rows, claim }).catch(() => {}),
      claim: (cols, rows) => void this.request("session.claim", { channel, cols, rows }).catch(() => {}),
      detach: async () => {
        this.channelSinks.delete(channel)
        await this.request("session.detach", { channel }).catch(() => {})
      },
    }
  }

  close() {
    this.closed = true
    this.wire.end()
  }
}

function tryConnect(path: string): Promise<net.Socket | null> {
  if (process.platform !== "win32" && !existsSync(path)) return Promise.resolve(null)
  return new Promise((resolve) => {
    const s = net.connect(path)
    const fail = () => {
      s.destroy()
      resolve(null)
    }
    s.once("connect", () => {
      s.off("error", fail)
      resolve(s)
    })
    s.once("error", fail)
  })
}

/**
 * start arcod (daemonCommand) in the background, detached from this terminal so it outlives it.
 * windowsHide matters on Windows: without it the daemon (and every console program it starts)
 * would open its own visible console window, which Windows 11 shows as a Windows Terminal window.
 * it runs in the arco home, not wherever arco was first run: on Windows a long-lived process's
 * working directory can't be renamed or deleted.
 */
export function startDaemonDetached() {
  ensureDir(paths.logs)
  const logFd = openSync(paths.daemonLog, "a")
  const child = Bun.spawn(daemonCommand(), {
    cwd: paths.home,
    detached: true,
    windowsHide: true,
    stdin: "ignore",
    stdout: logFd,
    stderr: logFd,
    env: { ...cleanInheritedEnv(process.env), ARCO_DAEMON: "1" },
  })
  child.unref()
}

const processAlive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM"
  }
}

/**
 * stop the daemon and wait until its process has exited, so the next command starts a fresh one
 * instead of reaching this one on its way out. `exited` is false if it is still running after
 * `ms`. `stopped` lists the agents that were running in it (and so were stopped with it).
 */
export async function stopDaemon(
  ms = 10000,
  opts: { restart?: boolean } = {},
): Promise<{ pid: number; exited: boolean; stopped: SessionInfo[] }> {
  const c = await ArcoClient.connect({ autostart: false })
  const { pid } = await c.request("daemon.info")
  // a session's pid is set while its agent's process runs and cleared when it exits.
  const sessions = await c.request("session.list", { external: false })
  const stopped = sessions.filter((s) => s.pid !== null)
  // restart: its clients (dashboards, attached terminals) wait for the next daemon.
  await c.request("daemon.stop", { restart: Boolean(opts.restart) })
  c.close()
  const end = Date.now() + ms
  while (processAlive(pid)) {
    if (Date.now() > end) return { pid, exited: false, stopped }
    await Bun.sleep(100)
  }
  return { pid, exited: true, stopped }
}

/** agents arco started that are mid-turn (or starting one): a restart would cut that turn short. */
export function atWork(sessions: SessionInfo[]): SessionInfo[] {
  return sessions.filter(
    (s) => s.kind !== "external" && s.pid !== null && (s.status === "working" || s.status === "starting"),
  )
}

export interface DaemonRestart {
  /** the daemon that was running, and the agents that ran in it; null when none was. */
  before: { pid: number; version: string | null; stopped: SessionInfo[] } | null
  pid: number
  version: string
  /** of the agents that were running: those the new daemon continues, and those left detached. */
  continued: SessionInfo[]
  detached: SessionInfo[]
}

/**
 * stop the daemon (if one runs) and start a fresh one, from this arco: the agents it ran continue in
 * the new one unless continuing is turned off ([sessions] continueAfterRestart).
 */
export async function restartDaemon(ms = 10000): Promise<DaemonRestart> {
  let before: DaemonRestart["before"] = null
  if (await isDaemonRunning()) {
    const c = await ArcoClient.connect({ autostart: false })
    const version = await c
      .request("daemon.info")
      .then((i) => i.version ?? null)
      .catch(() => null)
    c.close()
    const { pid, exited, stopped } = await stopDaemon(ms, { restart: true })
    if (!exited)
      throw new ArcoError(
        "daemon_still_running",
        `The arco daemon (pid ${pid}) was asked to stop but is still running.`,
      )
    before = { pid, version, stopped }
  }
  const c = await ArcoClient.connect({ client: "cli" })
  const info = await c.request("daemon.info")
  // it decides what continues as it starts, before it answers.
  const now = await c.request("session.list", { external: false })
  c.close()
  const byId = new Map(now.map((s) => [s.id, s]))
  const was = before?.stopped ?? []
  // as the new daemon has them: a detached one says why it wasn't continued.
  const nowOf = (s: SessionInfo) => byId.get(s.id) ?? []
  const continued = was.flatMap(nowOf).filter((s) => s.status !== "detached")
  const detached = was.flatMap(nowOf).filter((s) => s.status === "detached")
  return { before, pid: info.pid, version: info.version, continued, detached }
}

/** why a client's connection to the daemon ended: a restart, a stop, or nothing said (a crash, or an older daemon). */
export type DaemonGone = "restart" | "stopped" | "lost"

/** calls `gone` once this client's connection ends, with why. it replaces the client's onClose. */
export function onDaemonGone(c: ArcoClient, gone: (why: DaemonGone) => void) {
  let why: DaemonGone = "lost"
  c.on("daemon.stopping", (e: { restart?: boolean } | null) => (why = e?.restart ? "restart" : "stopped"))
  c.onClose = () => gone(why)
}

/**
 * a connection to the daemon that follows one that ended, within `ms`. it never starts one: a
 * restart brings its own, and a daemon that was stopped stays stopped.
 */
export async function reconnectDaemon(client: string, ms: number): Promise<ArcoClient | null> {
  const end = Date.now() + ms
  for (;;) {
    const c = await ArcoClient.connect({ autostart: false, client }).catch(() => null)
    if (c || Date.now() > end) return c
    await Bun.sleep(250)
  }
}

export async function isDaemonRunning(): Promise<boolean> {
  const s = await tryConnect(socketPath())
  if (s) s.destroy()
  return Boolean(s)
}
