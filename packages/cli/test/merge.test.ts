/**
 * Landing work: arco merge / sync / pr against a real daemon and real git worktrees.
 * Sessions are shells that are stopped right away; files are edited on disk like an agent would.
 */
import { afterAll, beforeAll, expect, test } from "bun:test"
import path from "node:path"
import os from "node:os"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { removeWhenFree } from "../../core/test/support/cleanup.ts"

const MAIN = path.resolve(import.meta.dir, "../src/main.ts")
const tmp = mkdtempSync(path.join(os.tmpdir(), "arco-merge-"))
const repo = path.join(tmp, "proj")
const env = {
  ...process.env,
  ARCO_HOME: path.join(tmp, "home"),
  // Skills of the machine's own stay out of it (Claude launches link them).
  ARCO_AGENTS_DIR: path.join(tmp, "agents"),
  ARCO_GEMINI_HOME: path.join(tmp, "gemini"),
  ARCO_SOCKET: process.platform === "win32" ? `\\\\.\\pipe\\arco-merge-${process.pid}` : path.join(tmp, "s.sock"),
  ARCO_SELF: JSON.stringify([process.execPath, MAIN]),
  ARCO_WATCH: "0",
  CLAUDE_CONFIG_DIR: path.join(tmp, "claude"),
  CODEX_HOME: path.join(tmp, "codex"),
  XDG_DATA_HOME: path.join(tmp, "xdg"),
}

async function run(...args: string[]) {
  const p = Bun.spawn([process.execPath, MAIN, ...args, "--json"], { env, cwd: repo, stdout: "pipe", stderr: "pipe" })
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  return {
    code,
    out: out.trim() ? JSON.parse(out) : null,
    err: err.trim() ? JSON.parse(err.trim().split("\n").pop()!) : null,
  }
}

async function arco(...args: string[]) {
  const r = await run(...args)
  if (r.code !== 0) throw new Error(`arco ${args.join(" ")} exited ${r.code}: ${JSON.stringify(r.err)}`)
  return r.out
}

function git(cwd: string, ...args: string[]) {
  const r = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" })
  return r.stdout.toString().trim()
}

const read = (...p: string[]) => readFileSync(path.join(...p), "utf8").replace(/\r\n/g, "\n")

async function task(title: string, edits: Record<string, string>) {
  const s = (await arco("new", "--agent", "shell", "--worktree", "--title", title)).session
  await arco("stop", s.id)
  for (const [file, text] of Object.entries(edits)) writeFileSync(path.join(s.worktreePath, file), text)
  return s
}

beforeAll(() => {
  mkdirSync(repo, { recursive: true })
  git(repo, "init", "-q", "-b", "main")
  git(repo, "config", "user.email", "t@example.com")
  git(repo, "config", "user.name", "t")
  git(repo, "config", "core.autocrlf", "false")
  writeFileSync(path.join(repo, "app.txt"), "one\ntwo\nthree\n")
  writeFileSync(path.join(repo, "notes.txt"), "notes\n")
  git(repo, "add", "-A")
  git(repo, "commit", "-qm", "init")
})

afterAll(async () => {
  await run("daemon", "stop")
  await Bun.sleep(400)
  await removeWhenFree(tmp)
}, 30000)

let a: any
let b: any

test("merge commits pending work and fast-forwards the checked-out base", async () => {
  a = await task("rename two", { "app.txt": "one\nTWO\nthree\n", "added.txt": "new file\n" })
  // Started before a lands, editing the same line.
  b = await task("rewrite two", { "app.txt": "one\n2\nthree\n" })
  const r = await arco("merge", a.id)
  expect(r.results[0]).toMatchObject({ status: "merged", target: "main", fastForward: true, committedPending: true })
  // The user's checkout of main now has the work, and the session is marked done.
  expect(read(repo, "app.txt")).toBe("one\nTWO\nthree\n")
  expect(read(repo, "added.txt")).toBe("new file\n")
  expect(git(repo, "status", "--porcelain")).toBe("")
  const s = (await arco("ls")).sessions.find((x: any) => x.id === a.id)
  expect(s.done).toBe(true)
  // Merging again is a no-op.
  expect((await arco("merge", a.id)).results[0].status).toBe("up_to_date")
}, 30000)

test("a predicted conflict changes nothing, sync hands it to the session, then merge lands it", async () => {
  const mainBefore = git(repo, "rev-parse", "main")
  const c = await run("merge", b.id)
  expect(c.code).toBe(1)
  expect(c.err).toMatchObject({ reason: "merge_conflict", next: `arco sync ${b.id}` })
  expect(c.err.message).toContain("app.txt")
  expect(git(repo, "rev-parse", "main")).toBe(mainBefore)
  expect(read(repo, "app.txt")).toBe("one\nTWO\nthree\n")

  const sy = await arco("sync", b.id, "--no-send")
  expect(sy).toMatchObject({ status: "conflict", files: ["app.txt"], sentToAgent: false })
  expect(read(b.worktreePath, "app.txt")).toContain("<<<<<<<")
  // While the conflict is open, merge refuses.
  expect((await run("merge", b.id)).err.reason).toBe("merge_in_progress")

  // The "agent" resolves it.
  writeFileSync(path.join(b.worktreePath, "app.txt"), "one\nTWO (2)\nthree\n")
  git(b.worktreePath, "add", "app.txt")
  git(b.worktreePath, "commit", "-q", "--no-edit")
  const m = await arco("merge", b.id)
  // After sync the branch already contains main, so main fast-forwards to the resolving merge commit.
  expect(m.results[0]).toMatchObject({ status: "merged", fastForward: true })
  expect(git(repo, "rev-list", "--parents", "-n", "1", "main").split(" ").length).toBe(3)
  expect(read(repo, "app.txt")).toBe("one\nTWO (2)\nthree\n")
}, 30000)

test("merging into a branch nobody has checked out moves only that branch", async () => {
  git(repo, "branch", "integration", "main")
  git(repo, "commit", "-q", "--allow-empty", "-m", "main moves on")
  const s = await task("notes", { "notes.txt": "notes\nmore\n" })
  const r = await arco("merge", s.id, "--into", "integration")
  expect(r.results[0]).toMatchObject({ status: "merged", target: "integration", checkout: null })
  expect(git(repo, "show", "integration:notes.txt")).toBe("notes\nmore")
  expect(read(repo, "notes.txt")).toBe("notes\n")
  expect(git(repo, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main")
}, 30000)

test("squash makes one single-parent commit; a dirty checkout is never overwritten", async () => {
  const s = await task("squash me", { "notes.txt": "squashed\n" })
  git(s.worktreePath, "commit", "-qam", "step one")
  writeFileSync(path.join(s.worktreePath, "extra.txt"), "x\n")
  const before = git(repo, "rev-parse", "main")
  const r = await arco("merge", s.id, "--squash")
  expect(r.results[0]).toMatchObject({ status: "merged", fastForward: false })
  expect(git(repo, "rev-list", "--parents", "-n", "1", "main").split(" ")).toEqual([r.results[0].commit, before])
  expect(git(repo, "log", "-1", "--format=%s", "main")).toBe("squash me")
  expect(read(repo, "extra.txt")).toBe("x\n")

  const t = await task("touch notes again", { "notes.txt": "from the agent\n" })
  writeFileSync(path.join(repo, "notes.txt"), "my local edit\n")
  const head = git(repo, "rev-parse", "main")
  const d = await run("merge", t.id)
  expect(d.code).toBe(1)
  expect(d.err.reason).toBe("target_dirty")
  expect(read(repo, "notes.txt")).toBe("my local edit\n")
  expect(git(repo, "rev-parse", "main")).toBe(head)
  git(repo, "checkout", "--", "notes.txt")
}, 30000)

test("pr pushes the branch to the remote (no GitHub remote: no gh)", async () => {
  const bare = path.join(tmp, "remote.git")
  Bun.spawnSync(["git", "init", "-q", "--bare", bare])
  git(repo, "remote", "add", "origin", bare)
  const s = await task("ship it", { "ship.txt": "shipped\n" })
  const dry = await arco("pr", s.id, "--dry-run")
  expect(dry).toMatchObject({ via: "dry-run", pushed: false, remote: "origin", base: "main" })
  expect(git(bare, "branch", "--list", s.branch)).toBe("")
  const r = await arco("pr", s.id)
  expect(r).toMatchObject({ via: "manual", pushed: true, branch: s.branch })
  expect(git(bare, "show", `${s.branch}:ship.txt`)).toBe("shipped")
}, 30000)

test("stack builds an integration branch in an order that merges cleanly and lists what conflicts", async () => {
  const mainHead = git(repo, "rev-parse", "main")
  const first = await task("shout one", { "app.txt": read(repo, "app.txt").replace(/^one$/m, "ONE") })
  const clash = await task("translate one", { "app.txt": read(repo, "app.txt").replace(/^one$/m, "uno") })
  const extra = await task("add a file", { "stack3.txt": "third\n" })
  const ids = [first.id, clash.id, extra.id]

  // "integration" is a branch already (an earlier test), so git can't nest one under it: said up front.
  const nested = await run("stack", ...ids, "--into", "integration/demo", "--dry-run")
  expect(nested.code).toBe(2)
  expect(nested.err.reason).toBe("invalid_arguments")
  expect(nested.err.message).toContain("a branch named integration exists")

  // A dry run plans on snapshots: no branch, no commits in the worktrees.
  const dry = await arco("stack", ...ids, "--into", "stack/demo", "--dry-run")
  expect(dry).toMatchObject({
    dryRun: true,
    created: "main",
    order: [first.id, extra.id],
    conflicts: [{ id: clash.id, files: ["app.txt"] }],
  })
  expect(git(repo, "branch", "--list", "stack/demo")).toBe("")
  expect(git(first.worktreePath, "status", "--porcelain")).not.toBe("")

  // For real: the conflicting one is skipped, the one after it still lands.
  const r = await run("stack", ...ids, "--into", "stack/demo")
  expect(r.code).toBe(1)
  expect(r.err).toMatchObject({ reason: "merge_conflict", next: `arco sync ${clash.id} --from stack/demo` })
  expect(r.out.merged.map((m: any) => m.id)).toEqual([first.id, extra.id])
  expect(git(repo, "show", "stack/demo:app.txt").split("\n")[0]).toBe("ONE")
  expect(git(repo, "show", "stack/demo:stack3.txt")).toBe("third")
  // The base is untouched, and stacking isn't landing: nothing is marked done.
  expect(git(repo, "rev-parse", "main")).toBe(mainHead)
  const s: any = (await arco("ls")).sessions.find((x: any) => x.id === first.id)
  expect(s.meta.stackedInto).toBe("stack/demo")
  expect(s.done).toBe(false)

  // Stacking again onto the existing branch: already there.
  const again = await arco("stack", extra.id, "--into", "stack/demo")
  expect(again.created).toBe(null)
  expect(again.merged[0]).toMatchObject({ id: extra.id, status: "up_to_date" })
}, 60000)
