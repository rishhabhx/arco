/**
 * a task across a folder's repositories (coordination/workspace.ts): a folder that isn't a repository holds several,
 * each with its own history, and one task changes more than one of them. it gets a folder of its own there with a
 * worktree of each on one branch, its env files and each repository's setup; its changes, checkpoints, merges, pull
 * requests and removal go repository by repository. a worktree of one repository gets its nested env files too.
 * a review sees a snapshot of each repository at once; stacking takes a task into every repository or none; its pull
 * requests are watched one per repository, with a stand-in gh (fake-gh.cjs) answering by the checkout's folder.
 */
import { afterAll, beforeAll, expect, test } from "bun:test"
import path from "node:path"
import os from "node:os"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { Store } from "../../core/src/platform/store.ts"
import { removeWhenFree } from "../../core/test/support/cleanup.ts"
import { cli, installFake, isolatedEnv } from "./harness.ts"

const tmp = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "arco-workspace-")))
const ws = path.join(tmp, "product")
const fakeBin = path.join(tmp, "bin")
const claudeLog = path.join(tmp, "claude.log")
const ghState = path.join(tmp, "gh.json")
const noticeLog = path.join(tmp, "notices.jsonl")
const win = process.platform === "win32"
const canRun = Boolean(Bun.which("node")) && (!win || Boolean(Bun.which("bash")))
const env = isolatedEnv(tmp, "workspace", {
  bin: fakeBin,
  extra: { FAKE_CLAUDE_LOG: claudeLog, FAKE_GH_STATE: ghState, ARCO_PR_POLL_MS: "500", ARCO_NOTIFY_LOG: noticeLog },
})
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
  installFake(fakeBin, "gh", "fake-gh.cjs")
  writeFileSync(ghState, JSON.stringify({ user: "me", prs: {} }))
})
afterAll(async () => {
  await run("daemon", "stop")
  await Bun.sleep(500)
  await removeWhenFree(tmp)
}, 30000)

const session = async (sid: string) => (await arco("ls")).sessions.find((s: any) => s.id === sid)
/** done with its turn: what's checked before stacking or typing into it. */
const settled = (sid: string) =>
  waitFor(async () => {
    const s = await session(sid)
    return s && !["starting", "working", "queued"].includes(s.status) ? s : null
  })
const started = (): any[] =>
  existsSync(claudeLog)
    ? readFileSync(claudeLog, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l))
        .filter((l) => l.interactive)
    : []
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
    // arco doesn't merge a task in the middle of a turn: its first one ends first.
    await settled(id)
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

/** what arco typed into a stand-in, from its conversation's record. */
function asked(agentSessionId: string): string {
  const out: string[] = []
  for (const f of new Bun.Glob(`projects/*/${agentSessionId}.jsonl`).scanSync({
    cwd: path.join(tmp, "claude"),
    absolute: true,
  }))
    for (const line of readFileSync(f, "utf8").split("\n"))
      if (line.trim() && JSON.parse(line).type === "user") out.push(String(JSON.parse(line).message?.content ?? ""))
  return out.join("\n")
}
/** what notifications said: news that came together is one notification, each piece in its title or body. */
const shown = (): string =>
  existsSync(noticeLog)
    ? readFileSync(noticeLog, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => `${JSON.parse(l).title}\n${JSON.parse(l).body}`)
        .join("\n")
    : ""

test.skipIf(!canRun)(
  "a review of a task across several repositories sees a snapshot of each, in a folder like the task's",
  async () => {
    cwd = ws
    const t = (await arco("new", "--repos", "fe,be", "--agent", "claude", "--title", "review me", "go")).session
    await settled(t.id)
    expect((await run("review", t.id, "--agent", "claude")).err.reason).toBe("nothing_to_review")
    // be's change isn't committed: the reviewer sees it all the same, and the author's files stay as they were.
    write(path.join(t.worktreePath, "be", "api.ts"), "export const api = 2\n")
    const rv = (await arco("review", t.id, "--agent", "claude")).session
    expect(rv.worktreePath).toBe(path.join(ws, ".arco", "tasks", `review-${t.id}-1`))
    expect(rv.meta.workspace.repos.map((r: any) => [r.name, r.branch])).toEqual([
      ["fe", null],
      ["be", null],
    ])
    // as git checks it out (with CRLF where core.autocrlf says so).
    expect(readFileSync(path.join(rv.worktreePath, "be", "api.ts"), "utf8").replace(/\r\n/g, "\n")).toBe(
      "export const api = 2\n",
    )
    expect(git(path.join(t.worktreePath, "be"), "status", "--porcelain")).toContain("api.ts")
    // told where each repository's change is, that the changes should fit together, and where its review goes.
    const reviewer = await waitFor(() =>
      started().find((l) => path.resolve(l.cwd).toLowerCase() === rv.worktreePath.toLowerCase()),
    )
    const prompt = reviewer.args.find((a: string) => a.includes("ARCO_REVIEW.md"))
    expect(prompt).toContain("git -C be diff")
    expect(prompt).toMatch(/git -C fe diff \w+ HEAD {3}\(no changes here/)
    expect(prompt).toContain("fit together")
    expect(reviewer.args[reviewer.args.indexOf("--add-dir") + 1]).toBe(ws)
    const done = await waitFor(async () => {
      const x = await session(rv.id)
      return x?.meta.reviewReady ? x : null
    })
    expect(done.meta.verdict).toBe("changes_requested")
    expect((await session(t.id)).meta.reviewVerdict).toBe("changes_requested")
    // removed, its snapshots go with it; the task's own worktrees stay.
    await arco("rm", rv.id)
    expect(existsSync(rv.worktreePath)).toBe(false)
    for (const dir of [fe, be]) expect(git(dir, "worktree", "list")).not.toContain(`review-${t.id}`)
    expect(existsSync(path.join(t.worktreePath, "be", "api.ts"))).toBe(true)
    await arco("rm", t.id)
  },
  90000,
)

test.skipIf(!canRun)(
  "stacking builds the integration branch in each repository; a task that conflicts in one is left out of all",
  async () => {
    cwd = ws
    const a = (await arco("new", "--repos", "fe,be", "--agent", "claude", "--title", "stack a", "go")).session
    const b = (await arco("new", "--repos", "fe,be", "--agent", "claude", "--title", "stack b", "go")).session
    cwd = fe
    const c = (await arco("new", "--agent", "claude", "--title", "stack c", "go")).session
    for (const x of [a, b, c]) await settled(x.id)
    write(path.join(a.worktreePath, "fe", "a.ts"), "a\n")
    write(path.join(a.worktreePath, "be", "shared.ts"), "from a\n")
    write(path.join(b.worktreePath, "fe", "b.ts"), "b\n")
    write(path.join(b.worktreePath, "be", "shared.ts"), "from b\n")
    write(path.join(c.worktreePath, "c.ts"), "c\n")

    const dry = await arco("stack", a.id, b.id, c.id, "--into", "integration/x", "--dry-run")
    expect(dry.order).toEqual([a.id, c.id])
    expect(dry.conflicts).toEqual([{ id: b.id, files: ["be/shared.ts"] }])
    expect(dry.repos.map((r: any) => [r.repo, r.created])).toEqual([
      ["fe", "main"],
      ["be", "main"],
    ])
    expect(git(fe, "branch", "--list", "integration/x")).toBe("")

    const r = await run("stack", a.id, b.id, c.id, "--into", "integration/x")
    expect(r.code).toBe(1)
    expect(r.err).toMatchObject({ reason: "merge_conflict", next: `arco sync ${b.id} --from integration/x` })
    // a and c in fe, a in be; b in neither, though it would have gone into fe alone.
    const files = (dir: string) => git(dir, "ls-tree", "--name-only", "integration/x").split("\n")
    expect(files(fe)).toEqual(expect.arrayContaining(["a.ts", "c.ts"]))
    expect(files(fe)).not.toContain("b.ts")
    expect(git(be, "show", "integration/x:shared.ts")).toBe("from a")
    expect(git(fe, "ls-tree", "--name-only", "main")).not.toContain("a.ts")
    expect((await session(a.id)).meta.stackedInto).toBe("integration/x")
    expect((await session(b.id)).meta.stackedInto ?? null).toBeNull()

    // bringing the integration branch in: into the repositories that have one; admin, which has none, is left be.
    cwd = ws
    const d = (await arco("new", "--repos", "fe,admin", "--agent", "claude", "--title", "stack d", "go")).session
    await settled(d.id)
    const synced = await arco("sync", d.id, "--from", "integration/x")
    expect(synced.repos.map((x: any) => [x.repo, x.status])).toEqual([["fe", "merged"]])
    expect(existsSync(path.join(d.worktreePath, "fe", "a.ts"))).toBe(true)
    for (const x of [a, b, c, d]) await arco("rm", x.id)
  },
  120000,
)

test.skipIf(!canRun)(
  "its pull request in each repository is watched: news says which, and it's done once each one is merged",
  async () => {
    cwd = ws
    const t = (await arco("new", "--repos", "fe,be", "--agent", "claude", "--title", "watch both", "go")).session
    // its conversation's id is known once its agent starts, after each repository's setup.
    const sid = (await settled(t.id)).agentSessionId
    const view = (repo: string, number: number, over: Record<string, unknown> = {}) => ({
      number,
      url: `https://github.com/acme/${repo}/pull/${number}`,
      state: "OPEN",
      isDraft: false,
      mergeable: "MERGEABLE",
      headRefOid: "aaa",
      statusCheckRollup: [{ __typename: "CheckRun", name: "test", status: "IN_PROGRESS", conclusion: "" }],
      reviews: [],
      comments: [],
      ...over,
    })
    const failed = [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "FAILURE" }]
    const setGh = (feView: unknown, beView: unknown) =>
      writeFileSync(
        ghState,
        JSON.stringify({ user: "me", prs: { [`fe:${t.branch}`]: feView, [`be:${t.branch}`]: beView } }),
      )
    setGh(view("fe", 21), view("be", 40))
    const w = await arco("pr", t.id, "--watch")
    expect(w.prs.fe.snapshot.number).toBe(21)
    expect(w.prs.be.snapshot.number).toBe(40)

    // be's check fails: the agent hears which repository's pull request, and where to look into it.
    setGh(view("fe", 21), view("be", 40, { statusCheckRollup: failed }))
    await waitFor(() => asked(sid).includes("Your pull request #40 in be"))
    expect(asked(sid)).toContain("run git and gh for it in be/")
    expect(asked(sid)).not.toContain("#21")
    await waitFor(() => shown().includes("be PR #40: check test failed"))

    // fe's is merged: not done while be's is open; then be's is, and it is.
    await settled(t.id)
    setGh(view("fe", 21, { state: "MERGED" }), view("be", 40, { statusCheckRollup: failed }))
    const one = await waitFor(async () => {
      const x = await session(t.id)
      return x?.meta.prs?.fe?.watching === false ? x : null
    })
    expect(one.done).toBe(false)
    setGh(view("fe", 21, { state: "MERGED" }), view("be", 40, { state: "MERGED" }))
    const both = await waitFor(async () => {
      const x = await session(t.id)
      return x?.done ? x : null
    })
    expect(both.meta.prs.be.note).toBe("stopped watching: the pull request was merged")
    await waitFor(() => shown().includes("fe PR #21: merged") && shown().includes("be PR #40: merged"))
    const store = new Store(path.join(tmp, "home", "arco.db"))
    try {
      expect(
        store
          .listEvents(t.id, 200)
          .filter((e) => e.type === "pr_news")
          .map((e) => (e.data as any).repo),
      ).toEqual(expect.arrayContaining(["fe", "be"]))
    } finally {
      store.db.close()
    }
  },
  90000,
)
