/**
 * A checkpoint of a session's files at each turn's end: refs/arco/turns/<id>/<n>, each a snapshot
 * commit made through a temporary index (the user's index and files are never touched to take
 * one). Turn 0 is how the files were when the agent started. They say what each turn changed,
 * and let the files go back to how they were after any turn.
 */
import { rmSync } from "node:fs"
import path from "node:path"
import { changedFiles, git, snapshot } from "../git/git.ts"
import type { ChangedFile } from "../types.ts"

export const turnRef = (id: string, n: number) => `refs/arco/turns/${id}/${n}`

export interface Turn {
  n: number
  commit: string
  /** When it was taken (epoch ms). */
  at: number
}

/** Takes the checkpoint for turn n. */
export async function recordTurn(worktree: string, id: string, n: number): Promise<Turn> {
  const s = await snapshot(worktree, turnRef(id, n))
  return { n, commit: s.commit, at: Date.now() }
}

/** The session's checkpoints, in order. */
export async function listTurns(cwd: string, id: string): Promise<Turn[]> {
  const r = await git(
    ["for-each-ref", "--format=%(refname) %(objectname) %(committerdate:unix)", `refs/arco/turns/${id}/`],
    { cwd, allowFail: true },
  )
  return r.stdout
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      const [ref, commit, at] = l.split(" ")
      return { n: Number(ref!.split("/").pop()), commit: commit!, at: Number(at) * 1000 }
    })
    .filter((t) => Number.isInteger(t.n))
    .sort((a, b) => a.n - b.n)
}

/** What turn n changed: from the checkpoint before it to its own. */
export async function turnChanges(
  cwd: string,
  turns: Turn[],
  n: number,
): Promise<{ from: string; to: string; files: ChangedFile[] } | null> {
  const i = turns.findIndex((t) => t.n === n)
  if (i <= 0) return null
  const from = turns[i - 1]!.commit
  const to = turns[i]!.commit
  return { from, to, files: await changedFiles(cwd, from, to) }
}

/**
 * Puts the worktree's files back as they were in `commit`: changed and removed files come back
 * from it, files made since are deleted. Only the files change: the index, HEAD and branch stay.
 */
export async function restoreFiles(
  worktree: string,
  commit: string,
): Promise<{ restored: string[]; deleted: string[] }> {
  const now = (await snapshot(worktree)).commit
  const d = await git(["diff", "--name-status", "--no-renames", "-z", commit, now], { cwd: worktree })
  const parts = d.stdout.split("\0").filter(Boolean)
  const restored: string[] = []
  const deleted: string[] = []
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const status = parts[i]!
    const file = parts[i + 1]!
    if (status === "A") deleted.push(file)
    else restored.push(file)
  }
  for (const f of deleted) rmSync(path.join(worktree, f), { force: true })
  // In batches: a long list of paths can pass the command line's limit.
  for (let i = 0; i < restored.length; i += 100) {
    await git(["restore", `--source=${commit}`, "--worktree", "--", ...restored.slice(i, i + 100)], { cwd: worktree })
  }
  return { restored, deleted }
}
