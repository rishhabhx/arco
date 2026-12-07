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
import { Store } from "../../core/src/platform/store.ts"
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
  installFake(fakeBin, "codex", "fake-codex.cjs")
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

test("arco settings continue keeps the list of accounts a session at its limit goes on with", async () => {
  expect(await arco("settings", "continue")).toEqual({ autoContinue: false, to: [] })
  await arco("settings", "continue", "add", "codex:default", "--model", "gpt-6")
  await arco("settings", "continue", "add", "claude:work", "--effort", "high")
  const moved = await arco("settings", "continue", "move", "2", "1", "--auto", "on")
  expect(moved).toEqual({
    autoContinue: true,
    to: [
      { account: "claude:work", model: null, effort: "high" },
      { account: "codex:default", model: "gpt-6", effort: null },
    ],
  })
  const bad = await run("settings", "continue", "add", "work")
  expect(bad.code).toBe(2)
  expect(JSON.parse(bad.err.split("\n").pop()!)).toMatchObject({ reason: "invalid_arguments" })
  expect((await arco("settings", "continue", "rm", "2")).to).toEqual([
    { account: "claude:work", model: null, effort: "high" },
  ])
  // what's saved, in config.toml, reads back the same.
  expect(readFileSync(path.join(tmp, "home", "config.toml"), "utf8")).toContain("[[continue.to]]")
  expect((await arco("settings", "continue", "clear", "--auto", "off")).to).toEqual([])
})

/** the stand-in's prompts in a conversation's record, in an account's folder. */
function asked(dir: string, nativeId: string): string[] {
  const out: string[] = []
  for (const f of new Bun.Glob(`projects/*/${nativeId}.jsonl`).scanSync({ cwd: dir, absolute: true }))
    for (const line of readFileSync(f, "utf8").split("\n"))
      if (line.trim() && JSON.parse(line).type === "user") out.push(String(JSON.parse(line).message?.content ?? ""))
  return out
}
/** the session's events, read from the database (the daemon keeps writing it meanwhile). */
async function events(id: string): Promise<{ type: string; data: any }[]> {
  const store = new Store(path.join(tmp, "home", "arco.db"))
  try {
    return store.listEvents(id, 500).sort((a, b) => a.id - b.id) as { type: string; data: any }[]
  } finally {
    store.db.close()
  }
}

test.skipIf(!canRun)(
  "at its usage limit a session goes on by itself: the same conversation on the next account, then another agent",
  async () => {
    installFake(fakeBin, "codex", "fake-codex.cjs")
    const work = (await arco("account", "add", "claude", "work")).account
    await arco("settings", "continue", "add", "claude:work")
    await arco("settings", "continue", "add", "codex:default", "--model", "gpt-6")
    await arco("settings", "continue", "--auto", "on")
    // every prompt on the default account hits the plan's limit.
    writeFileSync(path.join(tmp, "claude", "fake-limit"), "resets 5:40am")

    const s = (await arco("new", "--agent", "claude", "--title", "limited", "write one.txt")).session
    const moved = await waitFor(async () => {
      const x = await session(s.id)
      // moved, told to go on, and that turn ended.
      return x?.accountId === "claude:work" &&
        x.status === "waiting" &&
        x.meta.askedAt > x.meta.movedAt &&
        x.meta.turnEndedAt > x.meta.askedAt
        ? x
        : null
    })
    expect(moved.meta.autoContinues).toEqual([
      expect.objectContaining({ from: "claude:default", to: "claude:work", how: "switch" }),
    ])
    // the resume at the reset is off: it went on elsewhere.
    expect(moved.meta).toMatchObject({ resumeAtReset: false, autoContinuing: false, blocker: null })
    // the same conversation, told why it moved, in the other account's folder.
    expect(asked(work.profileDir, moved.agentSessionId)).toEqual([
      "write one.txt",
      "You hit the usage limit on claude:default, so arco moved this conversation to claude:work. Continue where you left off.",
    ])
    expect((await events(s.id)).map((e) => e.type)).toEqual(expect.arrayContaining(["limit", "auto_continued"]))

    // the work account hits its limit too: next in the list is another agent, given the whole conversation.
    writeFileSync(path.join(work.profileDir, "fake-limit"), "resets 5:40am")
    await arco("send", s.id, "write two.txt")
    const old = await waitFor(async () => {
      const x = await session(s.id)
      return x?.meta.handedOffTo ? x : null
    })
    const next = await session(old.meta.handedOffTo)
    expect(next).toMatchObject({ agent: "codex", accountId: "codex:default", worktreePath: s.worktreePath })
    expect(next.meta.model).toBe("gpt-6")
    expect(next.prompt).toContain("it hit its usage limit")
    expect(next.prompt).toContain(`.arco/conversations/${s.id}.md`)
    // its own settings went along; the hops too, so going round the list stops.
    expect(next.meta.prefs ?? {}).toEqual(old.meta.prefs ?? {})
    expect(next.meta.autoContinues.map((h: any) => [h.to, h.how])).toEqual([
      ["claude:work", "switch"],
      ["codex:default", "handoff"],
    ])
    expect(old.meta.resumeAtReset).toBe(false)
    await arco("stop", next.id)

    // with every account in the list out, it waits for the reset instead.
    await arco("settings", "continue", "rm", "2")
    const t = (await arco("new", "--agent", "claude", "--title", "waits", "write three.txt")).session
    const waits = await waitFor(async () => {
      const x = await session(t.id)
      return x?.meta.blocker === "usage limit" && x.meta.autoContinuing === false ? x : null
    })
    expect(waits.meta.resumeAtReset).toBe(true)
    const skipped = (await events(t.id)).find((e) => e.type === "auto_continue_skipped")
    expect(skipped?.data.passed).toEqual([{ account: "claude:work", why: "at its limit too" }])
    await arco("stop", t.id)
  },
  120000,
)

/** a tool call to arco's MCP server, as the agent in session `id` makes it. */
async function callTool(id: string, name: string, args: Record<string, unknown>): Promise<string> {
  const p = Bun.spawn([process.execPath, MAIN, "mcp"], {
    env: { ...env, ARCO_SESSION_ID: id },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
  })
  const send = (m: unknown) => {
    p.stdin.write(JSON.stringify(m) + "\n")
    p.stdin.flush()
  }
  send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } })
  send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } })
  p.stdin.end()
  const lines = (await new Response(p.stdout).text())
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l))
  const r = lines.find((l) => l.id === 2)
  if (r?.result?.isError) throw new Error(r.result.content[0].text)
  return r?.result?.content?.[0]?.text ?? ""
}

test.skipIf(!canRun)(
  "asked in its chat, an agent moves its conversation once its turn ends: another model goes on in the same session, another agent takes it over with the conversation",
  async () => {
    const s = (await arco("new", "--agent", "claude", "--title", "move me", "write moved.txt")).session
    await turnDone(s.id)

    // another model of the same agent: the conversation goes on in this session.
    const said = await callTool(s.id, "move_conversation", { model: "opus", message: "use opus" })
    expect(said).toContain("model opus")
    expect(said).toContain("end your turn")
    const switched = await waitFor(async () => {
      const x = await session(s.id)
      return x?.meta.model === "opus" && !x.meta.moving ? x : null
    })
    expect(switched.agent).toBe("claude")
    const store = new Store(path.join(tmp, "home", "arco.db"))
    try {
      const events = store.listEvents(s.id, 500).map((e) => e.type)
      expect(events).toContain("move_asked")
      expect(events).toContain("switched")
    } finally {
      store.db.close()
    }

    // another agent: a hand-off, and this session closes.
    await turnDone(s.id)
    const told = await callTool(s.id, "move_conversation", { agent: "codex", message: "switch to codex" })
    expect(told).toContain("Codex")
    const old = await waitFor(async () => {
      const x = await session(s.id)
      return x?.meta.handedOffTo ? x : null
    })
    expect(["stopped", "exited"]).toContain(old.status)
    const next = await session(String(old.meta.handedOffTo))
    expect(next).toMatchObject({ agent: "codex", worktreePath: s.worktreePath })
    expect(next.meta.handoffFrom).toBe(s.id)
    expect(next.prompt).toContain("switch to codex")
    expect(existsSync(path.join(s.worktreePath, ".arco", "conversations", `${s.id}.md`))).toBe(true)

    // asked again of the closed session, it says so.
    await expect(callTool(s.id, "move_conversation", { agent: "claude" })).rejects.toThrow(/already handed off/)
  },
  90_000,
)
