export type AgentKind = "claude" | "codex" | "opencode" | "antigravity" | "grok" | "fx" | "shell"
export const AGENT_KINDS: AgentKind[] = ["claude", "codex", "opencode", "antigravity", "grok", "fx", "shell"]

/** The kind of work a task is, chosen by the user; it picks the agent, model and effort (profiles.ts). */
export type TaskType = "general" | "ui" | "backend" | "fullstack" | "tough" | "bugfix" | "research"

/**
 * Process + agent state, as precise as the evidence allows.
 *  starting  spawned, no signal from the agent yet
 *  working   the agent is processing a turn
 *  waiting   the agent finished a turn or needs input (see `attention`)
 *  exited    process ended with code 0
 *  failed    process ended non-zero, or could not start
 *  stopped   the user stopped it
 *  detached  the daemon restarted and the process is gone; resumable if agentSessionId is known
 *  queued    waiting for a free slot on its account (concurrency limit)
 *  idle      an agent arco did not start that has gone quiet (it may have been closed)
 */
export type SessionStatus =
  | "starting"
  | "working"
  | "waiting"
  | "exited"
  | "failed"
  | "stopped"
  | "detached"
  | "queued"
  | "idle"
export const LIVE_STATUSES: SessionStatus[] = ["starting", "working", "waiting"]

/** A turn that ended on an error other than the plan's limit (session meta.turnFailed). */
export interface TurnFailure {
  /** The agent's error type, where it gives one ("rate_limit", "overloaded"…). */
  error: string
  message: string
  at: number
  /** When arco asks the agent to go on, after a passing error; null when it won't. */
  retryAt: number | null
}

export type Attention = "permission" | "input" | "error" | null
/** external: an agent arco did not start, seen through the records it keeps on disk. */
export type SessionKind = "task" | "review" | "shell" | "login" | "external"

export interface SessionInfo {
  id: string
  title: string
  kind: SessionKind
  agent: AgentKind
  accountId: string | null
  repoPath: string | null
  worktreePath: string
  branch: string | null
  baseRef: string | null
  status: SessionStatus
  attention: Attention
  done: boolean
  agentSessionId: string | null
  pid: number | null
  exitCode: number | null
  prompt: string | null
  parentId: string | null
  createdAt: number
  updatedAt: number
  lastActivityAt: number | null
  /** Interactive clients currently attached (TUI panes, external terminals). */
  attached: number
  cols: number
  rows: number
  meta: Record<string, unknown>
}

export type AccountProvider = "claude" | "codex" | "opencode" | "antigravity" | "grok" | "fx"

/** A service that serves many providers' models behind one API key. */
export type Gateway = "vercel" | "openrouter"

export interface AccountInfo {
  id: string
  provider: AccountProvider
  label: string
  /** null for the provider's normal login (no profile override). */
  profileDir: string | null
  createdAt: number
  isDefault: boolean
  /** Runs its agent's models through this gateway, with an API key arco keeps (gateways.ts); null: the agent's own sign-in. */
  gateway: Gateway | null
}

/** Who an account is signed in as, as its agent reports it. Whatever the agent doesn't say is null. */
export interface AccountStatus {
  /** null: arco can't tell (the agent didn't answer, or keeps its sign-in where arco doesn't look). */
  signedIn: boolean | null
  /** How it signs in: "Claude subscription", "Anthropic Console", "ChatGPT", "API key"… */
  method: string | null
  email: string | null
  /** The plan as the agent names it (team, max, pro, plus…). */
  plan: string | null
  org: string | null
  /** Where this came from ("claude auth status"), or why it's unknown. */
  source: string
  checkedAt: number
}

/** A folder the user works in, saved under a name: one repo, or a parent of several. */
export interface ProjectInfo {
  id: string
  name: string
  path: string
  createdAt: number
  /** When it was last opened in the dashboard; null if never. */
  openedAt: number | null
}

/** A git repository inside a project (the project folder itself counts when it is one). */
export interface ProjectRepo {
  path: string
  /** Relative to the project folder; "." for the folder itself. */
  rel: string
  /** The checked-out branch; null when detached or unreadable. */
  branch: string | null
}

export interface ProjectView extends ProjectInfo {
  /** False when the folder is gone (moved or deleted); the project stays until removed. */
  exists: boolean
  repos: ProjectRepo[]
}

export interface ChangedFile {
  path: string
  status: string
  additions: number | null
  deletions: number | null
}

export interface ConflictReport {
  repoPath: string
  scannedAt: number
  /** Files changed by more than one live session. */
  overlaps: { path: string; sessions: string[] }[]
  /** Pairs whose changes would not merge cleanly, from `git merge-tree`. */
  conflicts: { a: string; b: string; files: string[] }[]
  /** Checkouts where more than one live agent is editing the same files on disk. */
  shared: { path: string; sessions: string[] }[]
  /** Sessions whose changes conflict with the current tip of their base branch. */
  baseConflicts: { session: string; baseRef: string; files: string[] }[]
  errors: { session: string; message: string }[]
}

export interface CreateSessionParams {
  /** Omitted: the task type's profile, else the default agent. */
  agent?: AgentKind
  /** The kind of work: fills in agent, model and effort that weren't given, from its profile. */
  taskType?: TaskType
  title?: string
  prompt?: string
  /** Omitted: the task type's profile, else the provider's default. null: the provider's default. */
  accountId?: string | null
  /** Repo to work in (any path inside it). */
  cwd: string
  /** true: new worktree + branch. false: run in cwd. */
  worktree?: boolean
  baseRef?: string
  kind?: SessionKind
  parentId?: string | null
  /** Model override, e.g. "haiku" (Claude), "gpt-6-luna" (Codex), "opencode/…" (OpenCode). */
  model?: string
  /** Effort override, e.g. "high" (Claude --effort, Codex model_reasoning_effort). */
  effort?: string
  /** Continue this native agent session instead of starting a new one (adopting an external session). */
  resumeAgentSessionId?: string
  /** Pipeline step that created this session. */
  pipeline?: { run: string; step: string }
  /** "acp": drive the agent over the Agent Client Protocol (arco acp-bridge) instead of its own TUI. */
  transport?: "tui" | "acp"
  /** ACP sessions: answer permission requests in the terminal ("ask") or approve them ("auto"). */
  approve?: "ask" | "auto"
  cols?: number
  rows?: number
}

/** Where a number came from. Missing data is "unknown", never zero. */
export type Provenance = "reported" | "counted" | "estimated" | "unknown"

export interface UsageInfo {
  model: string | null
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; reasoning: number } | null
  tokensSource: Provenance
  costUSD: number | null
  costSource: Provenance
  costNote: string | null
  /** Plan limits as the provider reports them (e.g. Codex's 5h and weekly windows). */
  limits: { name: string; usedPercent: number; windowMinutes: number | null; resetsAt: number | null }[] | null
  limitsSource: Provenance
  /** When the limits were read, if not at `updatedAt` (a record can be newer than its last reading). */
  limitsAt?: number | null
  plan: string | null
  updatedAt: number
}
