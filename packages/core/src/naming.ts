/**
 * A session's title and branch name from a cheap model, when the user turned it on ([naming] in
 * config.toml): asked once, in the background, of `claude -p` (haiku by default), following the
 * repository's own conventions ([naming] instructions in arco.toml). It costs a few tokens per
 * session, so it's off unless asked for.
 */
import { resolveArgv } from "./adapters.ts"

export interface Naming {
  title: string
  branch: string
}

/** Set in a run arco makes for its own use: arco's global hooks fired by it report nothing. */
export const HELPER_ENV = "ARCO_HELPER"

/** What the model is asked: one line of JSON, nothing else. */
export function namingPrompt(task: string, instructions: string | null): string {
  return [
    "Name this coding task. Reply with exactly one line of JSON and nothing else:",
    '{"title": "<at most 60 characters, sentence case, no period>", "branch": "<a git branch name: lowercase, words joined by -, at most 40 characters>"}',
    instructions ? `The repository's naming conventions: ${instructions}` : "Start the branch with the kind of change (feat/, fix/, docs/, refactor/, test/, chore/).",
    "The task:",
    task.slice(0, 4000),
  ].join("\n")
}

/** The model's reply, checked: a title and a valid-looking branch name, or null. */
export function parseNaming(out: string): Naming | null {
  const m = /\{[^{}]*"title"[^{}]*\}/s.exec(out)
  if (!m) return null
  try {
    const j = JSON.parse(m[0]) as { title?: unknown; branch?: unknown }
    const title = typeof j.title === "string" ? j.title.replace(/\s+/g, " ").trim().slice(0, 80) : ""
    const branch = typeof j.branch === "string" ? j.branch.trim().toLowerCase() : ""
    if (!title || !/^[a-z0-9][a-z0-9._/-]{1,60}$/.test(branch) || /\.\.|\/\/|\.lock$|[./]$/.test(branch)) return null
    return { title, branch }
  } catch {
    return null
  }
}

/** Asks the model; null when it isn't there, fails, or answers something else. */
export async function nameTask(task: string, opts: { agent: string; model: string; instructions: string | null; cwd: string; timeoutMs?: number }): Promise<Naming | null> {
  if (opts.agent !== "claude") return null
  let argv: string[]
  try {
    // Not saved as a conversation: a saved one would show up as a Claude session of its own.
    argv = resolveArgv(["claude", "-p", "--no-session-persistence", "--model", opts.model, namingPrompt(task, opts.instructions)])
  } catch {
    return null
  }
  try {
    const env = { ...(process.env as Record<string, string>), [HELPER_ENV]: "1" }
    const p = Bun.spawn(argv, { cwd: opts.cwd, env, stdout: "pipe", stderr: "ignore", stdin: "ignore", windowsHide: true })
    const timer = setTimeout(() => p.kill(), opts.timeoutMs ?? 60_000)
    const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited])
    clearTimeout(timer)
    return code === 0 ? parseNaming(out) : null
  } catch {
    return null
  }
}
