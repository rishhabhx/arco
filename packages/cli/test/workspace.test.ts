/**
 * a task across a folder's repositories (coordination/workspace.ts): a folder that isn't a repository holds several,
 * each with its own history, and one task changes more than one of them. it gets a folder of its own there with a
 * worktree of each on one branch, its env files and each repository's setup; its changes, checkpoints, merges, pull
 * requests and removal go repository by repository. a worktree of one repository gets its nested env files too.
 */
import { afterAll, beforeAll, expect, test } from "bun:test"
import path from "node:path"
import os from "node:os"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { removeWhenFree } from "../../core/test/support/cleanup.ts"
import { cli, installFake, isolatedEnv } from "./harness.ts"

const tmp = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "arco-workspace-")))
const ws = path.join(tmp, "product")
const fakeBin = path.join(tmp, "bin")
const claudeLog = path.join(tmp, "claude.log")
const win = process.platform === "win32"
const canRun = Boolean(Bun.which("node")) && (!win || Boolean(Bun.which("bash")))
const env = isolatedEnv(tmp, "workspace", { bin: fakeBin, extra: { FAKE_CLAUDE_LOG: claudeLog } })
let cwd = ws
const { run, arco } = cli(env, () => cwd)

function git(dir: string, ...args: string[]) {
  const r = Bun.spawnSync(["git", ...args], { cwd: dir, stdout: "pipe", stderr: "pipe" })
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`)
  return r.stdout.toString().trim()
}
function write(file: string, text: string) {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, text)
}
/** a repository with one commit on main, a bare remote, and env files git ignores. */
function repo(name: string, files: Record<string, string>, ignored: Record<string, string> = {}) {
  const dir = path.join(ws, name)
  mkdirSync(dir, { recursive: true })
  git(dir, "init", "-q", "-b", "main")
  git(dir, "config", "user.email", "t@example.com")
  git(dir, "config", "user.name", "t")
  write(path.join(dir, ".gitignore"), ".env*\nnode_modules/\nsetup-ran.txt\n")
  for (const [f, text] of Object.entries(files)) write(path.join(dir, f), text)
  git(dir, "add", "-A")
  git(dir, "commit", "-qm", "init")
  for (const [f, text] of Object.entries(ignored)) write(path.join(dir, f), text)
  const remote = path.join(tmp, "remotes", `${name}.git`)
  mkdirSync(remote, { recursive: true })
  git(remote, "init", "-q", "--bare")
  git(dir, "remote", "add", "origin", remote)
  return dir
}
async function waitFor<T>(fn: () => Promise<T | undefined | false | null> | T | undefined | false | null, ms = 30000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const v = await fn()
    if (v) return v
    await Bun.sleep(200)
  }
  throw new Error("timed out")
}

let fe = ""
let be = ""
let admin = ""
beforeAll(() => {
  fe = repo(
    "fe",
    { "README.md": "fe\n", "apps/web/index.ts": "export {}\n" },
    { ".env": "API=1\n", "apps/web/.env.local": "WEB=1\n", "node_modules/x/.env": "NOT=copied\n" },
  )
  be = repo(
    "be",
    { "server.ts": "export {}\n", "arco.toml": '[worktree]\nsetup = "echo ready> setup-ran.txt"\n' },
    { ".env": "DB=1\n" },
  )
  admin = repo("admin", { "admin.ts": "export {}\n" })
  // the folder's own: its instructions and an env file, outside every repository.
  write(path.join(ws, "CLAUDE.md"), "# product\n")
  write(path.join(ws, ".env"), "ROOT=1\n")
  installFake(fakeBin, "claude", "fake-claude.cjs")
})
afterAll(async () => {
  await run("daemon", "stop")
  await Bun.sleep(500)
  await removeWhenFree(tmp)
}, 30000)

let id = ""
let folder = ""

test.skipIf(!canRun)(
  "a task across the folder's repositories gets a folder of its own: a worktree of each on one branch, its env files, each one's setup",
  async () => {
    const unknown = await run("new", "--repos", "fe,web", "--agent", "claude", "x")
    expect(unknown.code).toBe(1)
    expect(unknown.err.message).toContain("Its repositories: admin, be, fe")

    const s = (await arco("new", "--repos", "fe,be,admin", "--agent", "claude", "--title", "add search", "go")).session
    id = s.id
    folder = path.join(ws, ".arco", "tasks", "add-search")
    expect(s).toMatchObject({ worktreePath: folder, branch: "arco/add-search", repoPath: null })
    expect(s.meta.workspace.repos.map((r: any) => [r.name, r.baseRef])).toEqual([
      ["fe", "main"],
      ["be", "main"],
      ["admin", "main"],
    ])
    for (const name of ["fe", "be", "admin"])
      expect(git(path.join(folder, name), "branch", "--show-current")).toBe("arco/add-search")
    // env files, nested ones too; none from a folder git leaves out whole.
    expect(readFileSync(path.join(folder, "fe", ".env"), "utf8")).toBe("API=1\n")
    expect(readFileSync(path.join(folder, "fe", "apps", "web", ".env.local"), "utf8")).toBe("WEB=1\n")
    expect(existsSync(path.join(folder, "fe", "node_modules"))).toBe(false)
    expect(readFileSync(path.join(folder, "be", ".env"), "utf8")).toBe("DB=1\n")
    expect(readFileSync(path.join(folder, ".env"), "utf8")).toBe("ROOT=1\n")
    // what the agent reads first: its folders, and the folder's own instructions.
    const told = readFileSync(path.join(folder, "AGENTS.md"), "utf8")
    expect(told).toContain("`fe/`: fe, from `main`")
    expect(told).toContain(path.join(ws, "CLAUDE.md"))
    expect(readFileSync(path.join(folder, "CLAUDE.md"), "utf8")).toBe("@AGENTS.md\n")
    // be's setup ran in be's worktree; then the agent started in the task's folder, the whole folder at hand.
    await waitFor(() => existsSync(path.join(folder, "be", "setup-ran.txt")))
    const started = await waitFor(() =>
      existsSync(claudeLog)
        ? readFileSync(claudeLog, "utf8")
            .split("\n")
            .filter(Boolean)
            .map((l) => JSON.parse(l))
            .find((l) => l.interactive)
        : null,
    )
    expect(path.resolve(started.cwd).toLowerCase()).toBe(folder.toLowerCase())
    expect(started.args[started.args.indexOf("--add-dir") + 1]).toBe(ws)
    // its checkpoints are taken in each repository.
    await waitFor(
      () => git(fe, "for-each-ref", `refs/arco/turns/${id}/`) && git(be, "for-each-ref", `refs/arco/turns/${id}/`),
    )
    // the folder's repositories list them once: the task's worktrees aren't more of them.
    const p = await arco("project", "add", ws, "--name", "product")
    expect(p.project.repos.map((r: any) => r.rel).sort()).toEqual(["admin", "be", "fe"])
  },
  90000,
)

test.skipIf(!canRun)(
  "its changes, pull requests and merges go repository by repository, and a conflict in one merges none",
  async () => {
    write(path.join(folder, "fe", "README.md"), "fe with search\n")
    write(path.join(folder, "be", "search.ts"), "export const search = 1\n")
    const d = await arco("diff", id)
    expect(d.files.map((f: any) => f.path).sort()).toEqual(["be/search.ts", "fe/README.md"])
    expect(d.patch).toContain("a/fe/README.md")
    expect(d.patch).toContain("b/be/search.ts")
    expect((await arco("diff", id, "--file", "be/search.ts")).patch).not.toContain("README")

    // a pull request in each repository it changed; admin has nothing to send.
    const pr = await arco("pr", id, "--dry-run")
    const byRepo = Object.fromEntries(pr.repos.map((r: any) => [r.repo, r]))
    expect(byRepo.fe.commands[0]).toEqual(["git", "push", "-u", "origin", "arco/add-search:arco/add-search"])
    expect(byRepo.be.via).toBe("dry-run")
    expect(byRepo.admin.skipped).toContain("no commits")

    // fe's main moved on in the same line: merging finds it first, and nothing is merged anywhere.
    write(path.join(fe, "README.md"), "fe moved on\n")
    git(fe, "commit", "-qam", "moved on")
    const beMain = git(be, "rev-parse", "main")
    const conflict = await run("merge", id)
    expect(conflict.code).toBe(1)
    expect(conflict.err.message).toContain("fe/README.md")
    expect(git(be, "rev-parse", "main")).toBe(beMain)

    // fe's change made so it fits: now every repository's work goes in; admin's had none.
    write(path.join(folder, "fe", "README.md"), "fe moved on\n")
    write(path.join(folder, "fe", "search.ts"), "export {}\n")
    const merged = (await arco("merge", id)).results[0]
    expect(Object.fromEntries(merged.repos.map((r: any) => [r.repo, r.status]))).toEqual({
      fe: "merged",
      be: "merged",
      admin: "up_to_date",
    })
    expect(git(be, "show", "main:search.ts")).toBe("export const search = 1")
    expect(git(fe, "show", "main:search.ts")).toBe("export {}")
  },
  90000,
)

test.skipIf(!canRun)(
  "handed to another agent, it goes on across the same repositories; removed, its worktrees and folder go, its branches stay",
  async () => {
    write(path.join(folder, "be", "more.ts"), "export {}\n")
    const next = (await arco("handoff", id, "--agent", "claude")).session
    expect(next.worktreePath).toBe(folder)
    expect(next.branch).toBe("arco/add-search")
    expect(next.meta.workspace.repos.map((r: any) => r.name)).toEqual(["fe", "be", "admin"])
    expect((await arco("diff", next.id)).files.map((f: any) => f.path)).toEqual(["be/more.ts"])

    await arco("rm", next.id)
    expect(existsSync(folder)).toBe(false)
    for (const dir of [fe, be, admin]) {
      expect(git(dir, "worktree", "list")).not.toContain("add-search")
      expect(git(dir, "branch", "--list", "arco/add-search")).toContain("arco/add-search")
      expect(git(dir, "for-each-ref", `refs/arco/turns/${next.id}/`)).toBe("")
    }
  },
  120000,
)

test.skipIf(!canRun)(
  "a worktree of one repository gets its env files too, nested ones included",
  async () => {
    cwd = fe
    const s = (await arco("new", "--agent", "claude", "--title", "one repo", "go")).session
    expect(s.repoPath).toBe(fe)
    expect(readFileSync(path.join(s.worktreePath, "apps", "web", ".env.local"), "utf8")).toBe("WEB=1\n")
    expect(s.meta.copied).toEqual(expect.arrayContaining([".env", "apps/web/.env.local"]))
    await arco("rm", s.id)
  },
  60000,
)
