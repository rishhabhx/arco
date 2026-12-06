/**
 * Warm worktrees: copy ignored build state (node_modules, .venv, target, ...) from the main
 * checkout into a new worktree before the agent starts, so its first step isn't a full reinstall.
 *
 *  - Copy-on-write where the platform has it: `cp -c` (APFS clones) on macOS, `cp --reflink=auto`
 *    on Linux (btrfs, xfs); elsewhere a plain copy, multithreaded robocopy on Windows.
 *  - Only entries git ignores are copied, so tracked files are never overwritten, and an entry the
 *    worktree already has is left alone.
 */
import path from "node:path"
import { existsSync } from "node:fs"
import { git } from "./git.ts"

export interface WarmResult {
  entry: string
  status: "copied" | "skipped" | "failed"
  method: string | null
  ms: number
  note: string | null
}

async function exec(argv: string[], ok: (code: number) => boolean): Promise<{ ok: boolean; err: string }> {
  const p = Bun.spawn(argv, { stdout: "ignore", stderr: "pipe", stdin: "ignore", windowsHide: true })
  const [err, code] = await Promise.all([new Response(p.stderr).text(), p.exited])
  return { ok: ok(code), err: err.trim().split("\n").slice(-2).join(" ") }
}

async function copyTree(src: string, dst: string): Promise<{ ok: boolean; method: string; err: string }> {
  if (process.platform === "darwin") {
    const r = await exec(["cp", "-c", "-R", src, dst], (c) => c === 0)
    if (r.ok) return { ok: true, method: "clone (cp -c)", err: "" }
    const plain = await exec(["cp", "-R", src, dst], (c) => c === 0)
    return { ...plain, method: "copy" }
  }
  if (process.platform === "win32") {
    // robocopy exit codes below 8 mean success (1: files were copied).
    const r = await exec(
      ["robocopy", src, dst, "/E", "/MT:16", "/R:0", "/W:0", "/NFL", "/NDL", "/NJH", "/NJS", "/NP"],
      (c) => c < 8,
    )
    return { ...r, method: "copy (robocopy)" }
  }
  const r = await exec(["cp", "-R", "--reflink=auto", src, dst], (c) => c === 0)
  return { ...r, method: "reflink if supported (cp --reflink=auto)" }
}

export async function warmWorktree(repoRoot: string, worktree: string, entries: string[]): Promise<WarmResult[]> {
  const out: WarmResult[] = []
  for (const entry of entries) {
    const t0 = Date.now()
    const src = path.join(repoRoot, entry)
    const dst = path.join(worktree, entry)
    const done = (status: WarmResult["status"], method: string | null, note: string | null) =>
      out.push({ entry, status, method, ms: Date.now() - t0, note })
    if (path.isAbsolute(entry) || entry.split(/[\\/]/).includes("..")) {
      done("skipped", null, "must be a path inside the repository")
      continue
    }
    if (!existsSync(src)) {
      done("skipped", null, "not in the main checkout")
      continue
    }
    if (existsSync(dst)) {
      done("skipped", null, "the worktree already has it")
      continue
    }
    const ignored = await git(["check-ignore", "-q", "--", entry], { cwd: repoRoot, allowFail: true })
    if (ignored.code !== 0) {
      done("skipped", null, "not ignored by git, so it isn't build state")
      continue
    }
    const r = await copyTree(src, dst)
    done(r.ok ? "copied" : "failed", r.method, r.ok ? null : r.err || "copy failed")
  }
  return out
}
