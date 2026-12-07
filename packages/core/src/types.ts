export type AgentKind = "claude" | "codex" | "opencode" | "antigravity" | "grok" | "fx" | "shell"
export const AGENT_KINDS: AgentKind[] = ["claude", "codex", "opencode", "antigravity", "grok", "fx", "shell"]

/** the kind of work a task is, chosen by the user; it picks the agent, model and effort (profiles.ts). */
export type TaskType = "general" | "ui" | "backend" | "fullstack" | "tough" | "bugfix" | "research"

/**
 * process + agent state, as precise as the evidence allows.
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

/** a turn that ended on an error other than the plan's limit (session meta.turnFailed). */
export interface TurnFailure {
  /** the agent's error type, where it gives one ("rate_limit", "overloaded"…). */
  error: string
  message: string
  at: number
  /** when arco asks the agent to go on, after a passing error; null when it won't. */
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
  /** interactive clients currently attached (TUI panes, external terminals). */
  attached: number
  cols: number
  rows: number
  meta: Record<string, unknown>
}

export type AccountProvider = "claude" | "codex" | "opencode" | "antigravity" | "grok" | "fx"

/** a service that serves many providers' models behind one API key. */
export type Gateway = "vercel" | "openrouter"

export interface AccountInfo {
  id: string
  provider: AccountProvider
  label: string
  /** null for the provider's normal login (no profile override). */
  profileDir: string | null
  createdAt: number
  isDefault: boolean
  /** runs its agent's models through this gateway, with an API key arco keeps (gateways.ts); null: the agent's own sign-in. */
  gateway: Gateway | null
}

/** who an account is signed in as, as its agent reports it. whatever the agent doesn't say is null. */
export interface AccountStatus {
  /** null: arco can't tell (the agent didn't answer, or keeps its sign-in where arco doesn't look). */
  signedIn: boolean | null
  /** how it signs in: "Claude subscription", "Anthropic Console", "ChatGPT", "API key"… */
  method: string | null
  email: string | null
  /** the plan as the agent names it (team, max, pro, plus…). */
  plan: string | null
  org: string | null
  /** where this came from ("claude auth status"), or why it's unknown. */
  source: string
  checkedAt: number
}

/** a model an agent offers, as it lists them: its id (what --model takes), its name, and the efforts it takes. */
export interface AccountModel {
  id: string
  label: string
  /** the reasoning efforts it takes, or null when it takes none (or doesn't say). */
  efforts: string[] | null
  isDefault: boolean
}

/**
 * what an account's agent said about the account when arco asked it directly, without a prompt (accounts/probe.ts):
 * who it's signed in as, the plan, how much of the plan's limits is used, and the models it offers.
 */
export interface AccountProbe {
  email: string | null
  org: string | null
  plan: string | null
  /** plan-limit windows as the agent reported them; null when it reports none (an API key, a plan without them). */
  limits: UsageInfo["limits"]
  models: AccountModel[] | null
  /** how it was asked: "claude get_usage", "codex app-server". */
  source: string
  at: number
  /** why asking failed, when it did (the rest is then what an earlier probe found, or null). */
  error: string | null
}

/** a folder the user works in, saved under a name: one repo, or a parent of several. */
export interface ProjectInfo {
  id: string
  name: string
  path: string
  createdAt: number
  /** when it was last opened in the dashboard; null if never. */
  openedAt: number | null
}

/** a git repository inside a project (the project folder itself counts when it is one). */
export interface ProjectRepo {
  path: string
  /** relative to the project folder; "." for the folder itself. */
  rel: string
  /** the checked-out branch; null when detached or unreadable. */
  branch: string | null
}

export interface ProjectView extends ProjectInfo {
  /** false when the folder is gone (moved or deleted); the project stays until removed. */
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
  /** files changed by more than one live session. */
  overlaps: { path: string; sessions: string[] }[]
  /** pairs whose changes would not merge cleanly, from `git merge-tree`. */
  conflicts: { a: string; b: string; files: string[] }[]
  /** checkouts where more than one live agent is editing the same files on disk. */
  shared: { path: string; sessions: string[] }[]
  /** sessions whose changes conflict with the current tip of their base branch. */
  baseConflicts: { session: string; baseRef: string; files: string[] }[]
  errors: { session: string; message: string }[]
}

export interface CreateSessionParams {
  /** omitted: the task type's profile, else the default agent. */
  agent?: AgentKind
  /** the kind of work: fills in agent, model and effort that weren't given, from its profile. */
  taskType?: TaskType
  title?: string
  prompt?: string
  /** omitted: the task type's profile, else the provider's default. null: the provider's default. */
  accountId?: string | null
  /** repo to work in (any path inside it). */
  cwd: string
  /** true: new worktree + branch. false: run in cwd. */
  worktree?: boolean
  /**
   * in a folder of several repositories (not one itself): the ones a task works across, by folder ("all": every one).
   * the task gets a folder of its own there with a worktree of each, all on one branch.
   */
  repos?: string[]
  baseRef?: string
  kind?: SessionKind
  parentId?: string | null
  /** model override, e.g. "haiku" (Claude), "gpt-6-luna" (Codex), "opencode/…" (OpenCode). */
  model?: string
  /** effort override, e.g. "high" (Claude --effort, Codex model_reasoning_effort). */
  effort?: string
  /** continue this native agent session instead of starting a new one (adopting an external session). */
  resumeAgentSessionId?: string
  /** pipeline step that created this session. */
  pipeline?: { run: string; step: string }
  /** "acp": drive the agent over the Agent Client Protocol (arco acp-bridge) instead of its own TUI. */
  transport?: "tui" | "acp" | "chat"
  /** ACP sessions: answer permission requests in the terminal ("ask") or approve them ("auto"). */
  approve?: "ask" | "auto"
  cols?: number
  rows?: number
}

/** where a number came from. missing data is "unknown", never zero. */
export type Provenance = "reported" | "counted" | "estimated" | "unknown"

export interface UsageInfo {
  model: string | null
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; reasoning: number } | null
  tokensSource: Provenance
  costUSD: number | null
  costSource: Provenance
  costNote: string | null
  /** plan limits as the provider reports them (e.g. Codex's 5h and weekly windows). */
  limits: { name: string; usedPercent: number; windowMinutes: number | null; resetsAt: number | null }[] | null
  limitsSource: Provenance
  /** when the limits were read, if not at `updatedAt` (a record can be newer than its last reading). */
  limitsAt?: number | null
  plan: string | null
  updatedAt: number
}
