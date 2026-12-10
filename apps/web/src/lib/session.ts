/** what a session is to the person looking at it: what it needs, what to call it, which project it belongs to. */
import type { SessionInfo } from "@arco/core/types"

export type Need = "you" | "working" | "idle" | "done" | "failed"

/**
 * needs you: it asks permission or a question, or waits on something only you can clear (arco's dashboard counts the
 * same). waiting alone is an agent at its prompt with its turn over: ready, not asking.
 */
export function needOf(s: SessionInfo): Need {
  if (s.attention === "permission" || s.attention === "input" || (s.status === "waiting" && blockerOf(s))) return "you"
  if (s.status === "failed" || s.attention === "error") return "failed"
  if (s.status === "working" || s.status === "starting") return "working"
  if (s.done || s.status === "exited" || s.status === "stopped") return "done"
  return "idle"
}

export function blockerOf(s: SessionInfo): string | null {
  return typeof s.meta.blocker === "string" ? s.meta.blocker : null
}

export function statusText(s: SessionInfo): string {
  const blocker = blockerOf(s)
  if (blocker) return `Waiting: ${blocker}`
  if (s.attention === "permission") return "Needs approval"
  if (s.attention === "input") return "Waiting for you"
  if (s.attention === "error") return "Hit an error"
  switch (s.status) {
    case "starting":
      return "Starting"
    case "working":
      return "Working"
    case "waiting":
      return "Ready"
    case "queued":
      return "Queued"
    case "failed":
      return "Failed"
    case "exited":
    case "stopped":
      return s.done ? "Done" : "Stopped"
    case "detached":
      return "Detached"
    default:
      return s.done ? "Done" : "Idle"
  }
}

export const titleOf = (s: SessionInfo) => s.title || s.prompt?.split("\n")[0]?.slice(0, 80) || s.id

export const isChat = (s: SessionInfo) => s.meta.transport === "chat"

/** the folder a session belongs to, for grouping: its repository, else the folder it works in. */
export function projectPathOf(s: SessionInfo): string {
  return (s.repoPath ?? s.worktreePath ?? "").replace(/\\/g, "/").replace(/\/+$/, "")
}

export const baseName = (p: string) => p.split("/").filter(Boolean).pop() ?? p

export interface DiffStat {
  files: number
  plus: number
  minus: number
}

export function changedOf(s: SessionInfo): DiffStat | null {
  const c = s.meta.changed as Partial<DiffStat> | undefined
  if (!c || typeof c.files !== "number" || c.files === 0) return null
  return { files: c.files, plus: c.plus ?? 0, minus: c.minus ?? 0 }
}

export interface PrRef {
  repo: string
  number: number
  url: string
  state: "OPEN" | "MERGED" | "CLOSED"
  draft: boolean
  mergeable: string
  checks: { passed: number; failed: number; pending: number }
  watching: boolean
}

/** the pull requests arco watches for a session (meta.pr, or meta.prs across repositories). */
export function prsOf(s: SessionInfo): PrRef[] {
  const many = s.meta.prs as Record<string, any> | null | undefined
  const entries: [string, any][] =
    many && typeof many === "object" ? Object.entries(many) : s.meta.pr ? [["", s.meta.pr]] : []
  return entries.flatMap(([repo, w]) => {
    const snap = w?.snapshot
    if (!snap || typeof snap.number !== "number") return []
    const states = Object.values((snap.checks ?? {}) as Record<string, string>)
    return [
      {
        repo,
        number: snap.number,
        url: String(snap.url),
        state: snap.state,
        draft: Boolean(snap.draft),
        mergeable: String(snap.mergeable ?? "UNKNOWN"),
        checks: {
          passed: states.filter((x) => x === "passed").length,
          failed: states.filter((x) => x === "failed").length,
          pending: states.filter((x) => x === "pending").length,
        },
        watching: Boolean(w.watching),
      },
    ]
  })
}
