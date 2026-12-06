/**
 * work going on elsewhere: a hand-off gives the next agent the whole conversation so far, and a session that hits its
 * usage limit goes on by itself on the next account in the user's list (auto-continue). driven by a stand-in Claude
 * Code (fake-claude.cjs) that runs the real hooks and keeps its conversation's record in its account's folder; its
 * limit is a fake-limit file in that folder.
 */
import { afterAll, beforeAll, expect, test } from "bun:test"
import path from "node:path"
import os from "node:os"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { removeWhenFree } from "../../core/test/support/cleanup.ts"
import { MAIN, installFake, isolatedEnv } from "./harness.ts"
const tmp = mkdtempSync(path.join(os.tmpdir(), "arco-handoff-"))
const repo = path.join(tmp, "proj")
const fakeBin = path.join(tmp, "bin")
const win = process.platform === "win32"
const canRun = Boolean(Bun.which("node")) && (!win || Boolean(Bun.which("bash")))

const env = isolatedEnv(tmp, "handoff", { bin: fakeBin, extra: { ARCO_LIMIT_GRACE_MS: "300" } })

async function run(...args: string[]) {
  const p = Bun.spawn([process.execPath, MAIN, ...args, "--json"], { env, cwd: repo, stdout: "pipe", stderr: "pipe" })
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  return { code, out: out.trim() ? JSON.parse(out) : null, err: err.trim() }
}
async function arco(...args: string[]) {
  const r = await run(...args)
  if (r.code !== 0) throw new Error(`arco ${args.join(" ")} exited ${r.code}: ${r.err}`)
  return r.out
}
async function waitFor<T>(fn: () => Promise<T | undefined | false | null>, ms = 30000): Promise<T> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const v = await fn().catch(() => null)
    if (v) return v
    await Bun.sleep(200)
  }
  throw new Error("timed out")
}
const session = async (id: string) => (await arco("ls")).sessions.find((s: any) => s.id === id)
/** waiting after a turn that started after `since`. */
const turnDone = (id: string, since = 0) =>
  waitFor(async () => {
    const x = await session(id)
    return x?.status === "waiting" && Number(x.meta.turnEndedAt ?? 0) > since ? x : null
  })
const git = (cwd: string, ...a: string[]) =>
  Bun.spawnSync(["git", ...a], { cwd, stdout: "pipe" })
    .stdout.toString()
    .trim()

beforeAll(() => {
  mkdirSync(repo, { recursive: true })
  git(repo, "init", "-q", "-b", "main")
  git(repo, "config", "user.email", "t@example.com")
  git(repo, "config", "user.name", "t")
  writeFileSync(path.join(repo, "a.txt"), "a\n")
  git(repo, "add", "-A")
  git(repo, "commit", "-qm", "init")
  mkdirSync(fakeBin, { recursive: true })
  installFake(fakeBin, "claude", "fake-claude.cjs")
})

afterAll(async () => {
  await run("daemon", "stop")
  await Bun.sleep(500)
  await removeWhenFree(tmp)
}, 30000)

test.skipIf(!canRun)(
  "a hand-off gives the next agent the whole conversation, kept in the worktree out of git's sight",
  async () => {
    const s = (await arco("new", "--agent", "claude", "--title", "conversation", "write one.txt")).session
    const first = await turnDone(s.id)
    await arco("send", s.id, "now write two.txt")
    await turnDone(s.id, Number(first.meta.turnEndedAt))

    const t = (await arco("handoff", s.id, "--agent", "claude")).session
    const rel = `.arco/conversations/${s.id}.md`
    expect(t.prompt).toContain(`Its whole conversation so far (4 messages`)
    expect(t.prompt).toContain(rel)
    expect(t.meta.conversationFiles).toEqual([rel])
    const file = path.join(s.worktreePath, rel)
    const text = readFileSync(file, "utf8")
    expect(text).toContain("# The conversation so far")
    expect(text).toMatch(/## User[^\n]*\n\nwrite one\.txt/)
    expect(text).toMatch(/## User[^\n]*\n\nnow write two\.txt/)
    expect(text).toContain("## Claude Code")
    // the worktree's status doesn't show it.
    expect(git(s.worktreePath, "status", "--porcelain")).not.toContain(".arco")
    expect((await session(s.id)).meta).toMatchObject({ handedOffTo: t.id, resumeAtReset: false })

    // handed on again: the next one is told about the first conversation too.
    await turnDone(t.id)
    const u = (await arco("handoff", t.id, "--agent", "claude")).session
    expect(u.prompt).toContain(`.arco/conversations/${t.id}.md`)
    expect(u.prompt).toContain(`It went on from an earlier conversation, in \`${rel}\``)
    expect(u.meta.conversationFiles).toEqual([rel, `.arco/conversations/${t.id}.md`])
    expect(existsSync(path.join(s.worktreePath, ".arco", "conversations", `${t.id}.md`))).toBe(true)
    await arco("stop", u.id)
  },
  90000,
)
