/** what the daemon's modules share: the session runtime, its limits and timings, and small helpers. */
import path from "node:path"
import { existsSync, openSync, readdirSync, readFileSync, readSync, closeSync, statSync, appendFileSync } from "node:fs"
import { paths } from "../platform/paths.ts"
import { ArcoError, type FrameDecoder, type Message } from "../protocol.ts"
import type { Mirror, PtyProcess } from "../terminal/pty.ts"
import { parseColors, type ReplyGate, type TerminalColors } from "../terminal/replies.ts"
import type { PrSnapshot } from "../coordination/prwatch.ts"
import type { ChatEngine } from "./chat.ts"
import type { Scope } from "../remote/scopes.ts"
import { antigravitySetupStatus, ensureAntigravitySetup, removeAntigravitySetup } from "../agents/antigravity.ts"
import { ensureGrokSetup, grokSetupStatus, removeGrokSetup } from "../agents/grok.ts"
import type { AccountStatus, AgentKind, SessionInfo, UsageInfo } from "../types.ts"

/** what a connection writes to: the local socket or pipe, or a remote device's WebSocket (remote/server.ts). */
export interface ConnSocket {
  write(data: Uint8Array): unknown
  readonly destroyed: boolean
  destroy(): void
  /** bytes written but not yet sent on (a WebSocket's buffer); the local socket doesn't say. */
  buffered?(): number
}

/**
 * who is on a connection. the local socket is the OS user and may do everything; a remote connection is pending
 * until its device signs the host's challenge (the auth request), then may do what the device's scopes allow.
 */
export type Principal =
  | { kind: "local" }
  | { kind: "pending"; nonce: string; failures: number }
  | { kind: "device"; deviceId: string; label: string; scopes: Scope[] }

export interface Conn {
  socket: ConnSocket
  decoder: FrameDecoder
  channels: Map<number, Channel>
  subscribed: boolean
  client: string
  principal: Principal
  /**
   * the connection can't keep up (a phone on a slow network): its terminals skip output and get the screen as it is
   * once it catches up, and its sessions' updates wait, the latest of each kept (daemon/flow.ts).
   */
  behind: boolean
  held: Map<string, Message>
}

export interface Channel {
  id: number
  conn: Conn
  rt: Runtime
  interactive: boolean
  cols: number
  rows: number
  claimedAt: number
  /** live output buffered while the attach snapshot is in flight. */
  pending: Uint8Array[] | null
  /** output was skipped while its connection was behind: it gets the screen again once it catches up. */
  stale?: boolean
}

export interface Runtime {
  info: SessionInfo
  mirror: Mirror
  pty: PtyProcess | null
  channels: Set<Channel>
  /** whose answers to terminal queries reach the agent, when the daemon can't give them itself. */
  replyGate: ReplyGate
  stopRequested: boolean
  phase: "setup" | "agent" | null
  resumed: boolean
  /** command to run instead of the adapter's (login flows). */
  argvOverride: string[] | null
  idleTimer: ReturnType<typeof setTimeout> | null
  /** asks the agent to go on after a turn failed on a passing error (meta.turnFailed.retryAt). */
  retryTimer: ReturnType<typeof setTimeout> | null
  /** times arco asked it to go on since a turn last went through: once is enough. */
  autoRetries: number
  activityDirty: boolean
  /** the agent's own records drive status (replaces the PTY-activity guess once seen). */
  recordsStatus: boolean
  /** the agent itself reported in (hook, plugin, records): screen guesses stop here. */
  heardFromAgent: boolean
  spawnedAt: number
  probeTimer: ReturnType<typeof setTimeout> | null
  lastProbeAt: number
  /**
   * a permission prompt mid-turn: reported by the agent's hook and not yet drawn, or shown on
   * screen. once one that was shown is gone, it has been answered.
   */
  turnPrompt: "reported" | "shown" | null
  /** when a prompt shown on screen was last seen gone: answered. a report of a prompt soon after is that one's, late. */
  promptAnsweredAt: number
  /** Codex's own hooks report for this run: they say when turns start and end. */
  codexHooks: boolean
  /** Codex turns already counted as ended: hooks run in the background, so one can come late. */
  codexEndedTurns: string[]
  /** Codex turns that asked for permission: their start, reported late, doesn't take that back. */
  codexAskedTurns: string[]
  /** how to start it once its account has a free slot (set while queued). */
  pendingLaunch: Launch | null
  /** the setup commands still to run after the one running now. */
  setupRest: SetupStep[]
  /** set while the agent is stopped to start again at once (a switch): its exit ends nothing. */
  restart: (() => void) | null
  /** set while arco types PR news or a queued message in: another waits for the turn this starts. */
  delivering: boolean
  /** something to type in came while it was typing, and waits. */
  deliverMissed: boolean
  /** a chat session's engine (meta.transport "chat"): its agent runs behind arco's chat, without a PTY. */
  chat: ChatEngine | null
}

/** statuses that hold one of an account's slots. */
export const ACTIVE: SessionInfo["status"][] = ["starting", "working"]

/** what arco types when it asks an agent to go on after a turn failed on a passing error. */
export const RETRY_PROMPT = "Your last turn was cut off by a temporary API error. Please continue where you left off."

/** what arco types into an agent whose turn ended because the arco daemon stopped. */
export const CONTINUE_PROMPT =
  "arco restarted while you were working, which cut your last turn short. Continue where you left off. A command you started may have finished, failed, or still be running: before you repeat one that changes files or other state, check whether it already took effect, and if you can't tell, say so instead of repeating it."

/** what arco types into an agent once the usage limit it hit has reset. */
export const LIMIT_RESUME_PROMPT = "Your usage limit has reset. Continue where you left off."

/**
 * how long after the reset arco waits: a provider's window can lag its own reset time a little.
 * ARCO_LIMIT_GRACE_MS shortens it for tests.
 */
export const LIMIT_RESUME_GRACE_MS =
  Number(process.env.ARCO_LIMIT_GRACE_MS) >= 0 && process.env.ARCO_LIMIT_GRACE_MS
    ? Number(process.env.ARCO_LIMIT_GRACE_MS)
    : 60_000

/** hit the limit again this soon after arco resumed it: the reset was wrong, or the plan is still out. */
export const LIMIT_RESUME_RETRY_MS = 10 * 60_000

/**
 * an account whose limit was hit without a reset named counts as out for this long (a plan's
 * shortest window); after that, an agent started on it finds out again.
 */
export const LIMIT_UNKNOWN_HOLD_MS = 5 * 3_600_000

/** how long after a session moved to another account or model its screen isn't read for a usage limit. */
export const MOVED_SCREEN_MS = 180_000

/** a reset further back than this (the daemon wasn't running) no longer resumes anything by itself. */
export const LIMIT_RESUME_OVERDUE_MS = 24 * 3_600_000

/** notices that come within this long of each other go out as one notification. */
export const NOTICE_GATHER_MS = 2000

/** the same news about the same session, again this soon, isn't sent again. */
export const NOTICE_REPEAT_MS = 30_000

/** typed into this recently: the user is looking at that session, and needs no notification. */
export const NOTICE_LOOKING_MS = 60_000

/**
 * how long the computer stays held awake after the last agent stops working, so one starting
 * right after finds it awake. ARCO_AWAKE_GRACE_MS shortens it for tests.
 */
export const AWAKE_GRACE_MS = process.env.ARCO_AWAKE_GRACE_MS ? Number(process.env.ARCO_AWAKE_GRACE_MS) : 60_000

/** how often a watched session's pull request is looked at. ARCO_PR_POLL_MS changes it for tests. */
export const PR_POLL_MS = process.env.ARCO_PR_POLL_MS ? Number(process.env.ARCO_PR_POLL_MS) : 120_000

/** wakes for comments alone, with no push between, after which arco stops watching (two bots can talk forever). */
export const PR_MAX_COMMENT_WAKES = 10

/** looks that failed in a row after which arco stops watching. */
export const PR_MAX_FAILURES = 8

/**
 * a session's pull request as arco watches it: meta.pr, or (a task across several repositories) meta.prs, one for
 * each repository's, by its folder there.
 */
export interface PrWatch {
  snapshot: PrSnapshot | null
  watching: boolean
  /** wakes for comments alone since the agent last pushed. */
  wakes: number
  failures: number
  /** why watching stopped, when it did by itself. */
  note: string | null
  at: number
}

/** a session's watched pull requests, each by its repository's folder ("" for a session in one repository). */
export function prWatches(info: Pick<SessionInfo, "meta">): { repo: string; watch: PrWatch }[] {
  const prs = info.meta.prs as Record<string, PrWatch> | null | undefined
  if (prs && typeof prs === "object") return Object.entries(prs).map(([repo, watch]) => ({ repo, watch }))
  const pr = info.meta.pr as PrWatch | null | undefined
  return pr ? [{ repo: "", watch: pr }] : []
}

/** where its pull requests stand together: merged once each one is, closed once each is merged or closed. */
export function prsState(info: Pick<SessionInfo, "meta">): "MERGED" | "CLOSED" | null {
  const states = prWatches(info)
    .map((x) => x.watch.snapshot?.state)
    .filter(Boolean)
  if (!states.length || states.some((s) => s === "OPEN")) return null
  return states.every((s) => s === "MERGED") ? "MERGED" : "CLOSED"
}

/** how often schedules are checked. ARCO_SCHEDULE_TICK_MS changes it for tests. */
export const SCHEDULE_TICK_MS = process.env.ARCO_SCHEDULE_TICK_MS ? Number(process.env.ARCO_SCHEDULE_TICK_MS) : 60_000

/** crash recoveries in a row (each within a few minutes of the last) after which a session waits for a person. */
export const CONTINUE_LIMIT = 3

export const CONTINUE_WINDOW_MS = 5 * 60_000

/** a session that was running when the daemon ended, saved in its meta until the next daemon picks it up. */
export interface Continuation {
  /** its status then: "working" means a turn was cut short. */
  from: SessionInfo["status"]
  attention: SessionInfo["attention"]
  /** still running its setup command: the agent itself never started. */
  inSetup: boolean
  at: number
  /** stopped: the daemon shut down cleanly. lost: it ended without doing so (a crash, a kill, a reboot). */
  cause: "stopped" | "lost"
}

/** a command that gets a new worktree ready, run in it before the agent starts ([worktree] setup). */
export interface SetupStep {
  cwd: string
  command: string
}

/** ignored directories ([worktree] warm) copied from a repository's main checkout into its new worktree. */
export interface WarmStep {
  repoPath: string
  worktreePath: string
  entries: string[]
}

export interface Launch {
  resume: boolean
  /** in order: each repository's, in a task across several. */
  setup: SetupStep[]
  /** first of all. */
  warm?: WarmStep[]
}

/**
 * dialogs that block an agent before it can work. nothing reports them (hooks start later), so the
 * screen is the only evidence; without this a background session would look busy while it waits.
 */
export const BLOCKERS: { agent: AgentKind | "*"; what: string; re: RegExp }[] = [
  {
    agent: "claude",
    what: "folder trust",
    re: /Is this a project you created or one you trust|Do you trust the files in this folder/i,
  },
  // a profile Claude Code hasn't run in yet (a new account) starts with its theme, then its security notes.
  {
    agent: "claude",
    what: "first-run setup",
    re: /Choose the text style that looks best with your terminal|Security notes:[\s\S]*Press Enter to continue/i,
  },
  { agent: "codex", what: "folder trust", re: /Trust this folder\?|Do you trust the contents of this directory/i },
  // hooks it hasn't been told to trust (arco gives its own only where they are, but for their review):
  // the question as it starts, or the list of hooks /hooks opens.
  { agent: "codex", what: "hooks review", re: /hooks? needs? review|\d+ hooks? (is|are) new or changed/i },
  {
    agent: "antigravity",
    what: "folder trust",
    re: /Do you trust the contents of this project\?|Antigravity CLI requires permission to read, edit, and execute files here/i,
  },
  {
    agent: "grok",
    what: "folder trust",
    re: /Do you trust the contents of this directory\?|Grok Build may run or modify contents in this directory/i,
  },
  { agent: "*", what: "update prompt", re: /Update available!|Update now \(|Skip until next version/i },
  // only the agents' own limit notices, so an agent writing about rate limiting doesn't trip it.
  {
    agent: "*",
    what: "usage limit",
    re: /You['’]ve hit your ([\w-]+ )?limit|usage limit (reached|exceeded)|Free limit reached|used today['’]s free messages/i,
  },
  { agent: "*", what: "sign in", re: /Select login method|Please (log|sign) in|run \/login|Not logged in/i },
]

/**
 * permission prompts in the middle of a turn. for agents whose hooks don't report them, the screen
 * is watched while they work, so a session waiting on one shows it instead of looking busy. for
 * those whose hooks do (`reported`) but say nothing once it is answered, the screen says when it's gone.
 */
/** how soon after a prompt is answered on screen a report of a prompt is taken for that one's, arriving late. */
export const LATE_REPORT_MS = 5000

export const TURN_PROMPTS: { agent: AgentKind; re: RegExp; reported?: true }[] = [
  { agent: "antigravity", re: /Requesting permission for:[\s\S]*?(No, cancel|Yes, )/ },
  { agent: "grok", re: /No, reject \(type to add feedback\)|Yes, and don['’]t ask again for anything/, reported: true },
  // a command, edits, permissions or input to a terminal, with its answers. its hooks report one (once
  // trusted); without them the screen is all there is.
  {
    agent: "codex",
    re: /Would you like to (run the following command|make the following edits|grant these permissions|send input to)[\s\S]*?(Yes, proceed|Yes, and don['’]t ask again|No, and tell Codex what to do differently)/,
  },
]

/** the agents whose hooks and MCP servers arco sets in their own config files. */
export function globalSetup(agent: unknown) {
  if (agent === "antigravity")
    return { ensure: ensureAntigravitySetup, remove: removeAntigravitySetup, status: antigravitySetupStatus }
  if (agent === "grok") return { ensure: ensureGrokSetup, remove: removeGrokSetup, status: grokSetupStatus }
  throw new ArcoError(
    "invalid_arguments",
    "--agent takes antigravity, grok or codex here; Claude Code's hooks are per account (no --agent).",
  )
}

/** Claude's notifications: a permission prompt or a question needs the user; the idle reminder doesn't. */
export function notificationAttention(pl: any): SessionInfo["attention"] {
  const type = String(pl?.notification_type ?? "")
  const msg = String(pl?.message ?? "")
  if (type === "idle_prompt" || /waiting for your input/i.test(msg)) return null
  if (type === "permission_prompt" || /permission|approve/i.test(msg)) return "permission"
  return "input"
}

export function externalId(key: string): string {
  return Bun.hash(key).toString(36).slice(-6).padStart(6, "0")
}

export function usageChanged(a: UsageInfo | undefined | null, b: UsageInfo | null) {
  if (!b) return false
  if (!a) return true
  return (
    JSON.stringify([a.tokens, a.costUSD, a.limits, a.model]) !==
    JSON.stringify([b.tokens, b.costUSD, b.limits, b.model])
  )
}

export type Handler = (conn: Conn, params: any) => Promise<unknown> | unknown

export const enc = new TextEncoder()

export function log(...args: unknown[]) {
  const line = `[${new Date().toISOString()}] ${args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ")}\n`
  try {
    appendFileSync(paths.daemonLog, line)
  } catch {}
  if (process.env.ARCO_DAEMON_FOREGROUND) process.stderr.write(line)
}

export function shortId(): string {
  return Math.random().toString(36).slice(2, 8)
}

export const colorsFile = () => path.join(paths.home, "colors.json")

/** present once the user installed arco's grok entries themselves: then they stay. */
export const grokKeepFile = () => path.join(paths.home, "grok-setup-kept")

export function loadColors(): TerminalColors | null {
  try {
    return parseColors(JSON.parse(readFileSync(colorsFile(), "utf8")))
  } catch {
    return null
  }
}

/** whether a path is a folder or inside it. */
export function isInsidePath(p: string, dir: string): boolean {
  const rel = path.relative(path.resolve(dir), path.resolve(p))
  return !rel.startsWith("..") && !path.isAbsolute(rel)
}

/** messages queued for a session's next turns. */
export function queueOf(info: SessionInfo): string[] {
  return Array.isArray(info.meta.queue)
    ? (info.meta.queue as unknown[]).filter((x): x is string => typeof x === "string")
    : []
}

/** bytes in a folder, links not followed; null if it can't be read (or holds more than 500,000 entries). */
export function dirSize(dir: string): number | null {
  let total = 0
  let entries = 0
  const stack = [dir]
  try {
    while (stack.length) {
      const d = stack.pop()!
      for (const e of readdirSync(d, { withFileTypes: true })) {
        if (++entries > 500_000) return null
        const p = path.join(d, e.name)
        if (e.isDirectory()) stack.push(p)
        else if (e.isFile()) total += statSync(p).size
      }
    }
    return total
  } catch {
    return null
  }
}

export function readTail(file: string, bytes: number): Uint8Array | null {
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

export function summarizePayload(pl: any) {
  if (!pl || typeof pl !== "object") return {}
  const out: Record<string, unknown> = {}
  for (const k of [
    "session_id",
    "hook_event_name",
    "message",
    "type",
    "thread-id",
    "notification_type",
    "stop_hook_active",
  ])
    if (k in pl) out[k] = pl[k]
  return out
}

/** who an account is signed in as, said in a few words for messages. */
export function who(st: AccountStatus): string {
  return st.email ? ` as ${st.email}` : st.method ? ` (${st.method})` : ""
}
