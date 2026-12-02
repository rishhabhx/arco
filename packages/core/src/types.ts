export type AgentKind = "claude" | "codex" | "opencode" | "shell"
export const AGENT_KINDS: AgentKind[] = ["claude", "codex", "opencode", "shell"]

/**
 * Process + agent state, as precise as the evidence allows.
 *  starting  spawned, no signal from the agent yet
 *  working   the agent is processing a turn
 *  waiting   the agent finished a turn or needs input (see `attention`)
 *  exited    process ended with code 0
 *  failed    process ended non-zero, or could not start
 *  stopped   the user stopped it
 *  detached  the daemon restarted and the process is gone; resumable if agentSessionId is known
 */
export type SessionStatus = "starting" | "working" | "waiting" | "exited" | "failed" | "stopped" | "detached"
export const LIVE_STATUSES: SessionStatus[] = ["starting", "working", "waiting"]

export type Attention = "permission" | "input" | "error" | null
export type SessionKind = "task" | "review" | "shell" | "login"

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

export type AccountProvider = "claude" | "codex" | "opencode"

export interface AccountInfo {
  id: string
  provider: AccountProvider
  label: string
  /** null for the provider's normal login (no profile override). */
  profileDir: string | null
  createdAt: number
  isDefault: boolean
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
  /** Sessions whose changes conflict with the current tip of their base branch. */
  baseConflicts: { session: string; baseRef: string; files: string[] }[]
  errors: { session: string; message: string }[]
}

export interface CreateSessionParams {
  agent: AgentKind
  title?: string
  prompt?: string
  accountId?: string | null
  /** Repo to work in (any path inside it). */
  cwd: string
  /** true: new worktree + branch. false: run in cwd. */
  worktree?: boolean
  baseRef?: string
  kind?: SessionKind
  parentId?: string | null
  cols?: number
  rows?: number
}
