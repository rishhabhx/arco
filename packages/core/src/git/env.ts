/**
 * the env files a new worktree needs. a worktree is a fresh checkout of what git tracks, and env files are kept out
 * of git, so without a copy of them its code can't run. they're found anywhere in the main checkout (its root and,
 * in a monorepo, each app's own), never inside a folder git leaves out whole (node_modules, build output).
 */
import { git } from "./git.ts"

/** .env, .env.local, .env.development.local, apps/web/.env… */
const ENV_FILE = /(^|\/)\.env(\.[^/]+)?$/

/** the repository's untracked env files, relative to its root, with forward slashes. */
export async function envFiles(repoRoot: string): Promise<string[]> {
  // untracked files, ignored ones included; a folder that's untracked as a whole is one entry ("node_modules/").
  const r = await git(["ls-files", "--others", "--directory", "-z"], { cwd: repoRoot, allowFail: true })
  if (r.code !== 0) return []
  return r.stdout.split("\0").filter((f) => f && !f.endsWith("/") && ENV_FILE.test(f))
}
