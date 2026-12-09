/**
 * the arco agent: arco's chat (daemon/chat.ts) with an agent (here the stand-in Claude Code, over stream-json) that
 * runs arco through its own tools. it starts in arco's folder, or a project's, with its instructions, comes back as
 * the same conversation, starts sessions in a project and waits on them, and is told, in its chat, when a session it
 * started finishes. the tools are driven over stdio the way the agent drives `arco mcp`.
 */
import { afterAll, beforeAll, expect, test } from "bun:test"
import path from "node:path"
import os from "node:os"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { removeWhenFree } from "../../core/test/support/cleanup.ts"
import { MAIN, installFake, isolatedEnv } from "./harness.ts"
// the real path: git reports a repository's that way (macOS's /private/var, Windows' long names).
const tmp = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "arco-agent-")))
const repo = path.join(tmp, "proj")
const home = path.join(tmp, "home")
const fakeBin = path.join(tmp, "bin")
const win = process.platform === "win32"
const canRun = Boolean(Bun.which("node")) && (!win || Boolean(Bun.which("bash")))

const claudeLog = path.join(tmp, "claude.log")
const env = isolatedEnv(tmp, "agent", { bin: fakeBin, extra: { FAKE_CLAUDE_LOG: claudeLog } })
/** what the stand-in was started with, and each message it was given. */
const logged = () =>
  existsSync(claudeLog)
    ? readFileSync(claudeLog, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : []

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
const git = (cwd: string, ...a: string[]) =>
  Bun.spawnSync(["git", ...a], { cwd, stdout: "pipe" })
    .stdout.toString()
    .trim()
/** `arco mcp` as the arco agent runs it. */
function mcp(sessionId: string) {
  const p = Bun.spawn([process.execPath, MAIN, "mcp"], {
    env: { ...env, ARCO_SESSION_ID: sessionId, ARCO_MCP_TOOLS: "agent,chat" },
    cwd: repo,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  })
  let buf = ""
  const waiting = new Map<number, (m: any) => void>()
  void (async () => {
    const dec = new TextDecoder()
    for await (const chunk of p.stdout as any) {
      buf += dec.decode(chunk, { stream: true })
      let nl: number
      while ((nl = buf.indexOf("\n")) >= 0) {
        const m = JSON.parse(buf.slice(0, nl))
        buf = buf.slice(nl + 1)
        if (typeof m.id === "number") waiting.get(m.id)?.(m)
      }
    }
  })()
  let next = 1
  const call = (method: string, params: unknown = {}) =>
    new Promise<any>((resolve) => {
      const id = next++
      waiting.set(id, resolve)
      p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n")
      p.stdin.flush()
    })
  const tool = async (name: string, args: unknown = {}) => {
    const r = await call("tools/call", { name, arguments: args })
    return { text: r.result.content[0].text as string, isError: r.result.isError as boolean }
  }
  return { call, tool, close: () => p.stdin.end(), exited: p.exited }
}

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

let me: any

test.skipIf(!canRun)(
  "arco agent starts the chat in arco's folder with its instructions, and comes back to it",
  async () => {
    me = (await arco("agent", "--agent", "claude")).session
    expect(me).toMatchObject({ agent: "claude", title: "arco agent", worktreePath: path.join(home, "agent") })
    expect(me.meta).toMatchObject({ orchestrator: true, transport: "chat", project: null })
    // nothing runs until it's written to.
    expect(me.pid).toBeNull()
    for (const f of ["AGENTS.md", "CLAUDE.md"])
      expect(readFileSync(path.join(home, "agent", f), "utf8")).toContain("You are the arco agent")
    expect(existsSync(path.join(home, "agent", "NOTES.md"))).toBe(true)

    // asked something: its answer, once its turn is done.
    const said = await arco("agent", "say", "hello there")
    expect(said).toMatchObject({ session: me.id, end: "completed", reply: "ok: hello there" })
    const started = logged().find((l) => l.stream)
    const arg = (name: string) => started.args[started.args.indexOf(name) + 1]
    expect(readFileSync(arg("--append-system-prompt-file"), "utf8")).toContain("You are the arco agent")
    // its tools: the arco agent's set; the ones that only read or start work need no one's approval.
    const allowed = String(arg("--allowedTools")).split(",")
    expect(allowed).toEqual(
      expect.arrayContaining(["mcp__arco__overview", "mcp__arco__start_session", "mcp__arco__read_conversation"]),
    )
    expect(allowed).not.toContain("mcp__arco__merge_session")
    expect(allowed).not.toContain("mcp__arco")
    // it's a chat: it reads the chat too (read_conversation).
    expect(JSON.parse(arg("--mcp-config")).mcpServers.arco.env.ARCO_MCP_TOOLS).toBe("agent,chat")
    // lean: arco's tools, reading files and its notes; none of the user's plugins, skills or other MCP servers.
    expect(started.args).toEqual(expect.arrayContaining(["--strict-mcp-config", "--setting-sources", "project,local"]))
    expect(arg("--tools")).toBe("Read,Grep,Glob,Edit,Write")
    // its notes are in arco's folder.
    expect(readFileSync(arg("--append-system-prompt-file"), "utf8")).toContain(path.join(home, "agent", "NOTES.md"))
    // asked again: the same one.
    expect((await arco("agent")).session.id).toBe(me.id)
    expect((await arco("agent", "status")).session.id).toBe(me.id)
    await waitFor(async () => (await session(me.id))?.status === "waiting")
  },
  60000,
)

test.skipIf(!canRun)(
  "its tools run arco: a session started in a project reports back, in the chat too",
  async () => {
    await arco("project", "add", repo, "--name", "proj")
    const m = mcp(me.id)
    const init = await m.call("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "t", version: "0" },
    })
    expect(init.result.instructions).toContain("run arco for the user")
    const tools = (await m.call("tools/list")).result.tools.map((t: any) => t.name)
    expect(tools).toEqual(
      expect.arrayContaining(["overview", "start_session", "wait_for_sessions", "run_arco", "read_conversation"]),
    )
    expect(tools).not.toContain("start_agents")
    expect(init.result.instructions).toContain("read_conversation")
    // what was said in its chat, as it reads it.
    const read = await m.tool("read_conversation", { query: "HELLO" })
    expect(read.isError).toBe(false)
    expect(read.text).toContain("#1 [user] hello there")

    const started = await m.tool("start_session", {
      project: "proj",
      prompt: "write one.txt",
      agent: "claude",
      title: "one",
    })
    expect(started.isError).toBe(false)
    const id = /^Started (\w+)/.exec(started.text)![1]!
    const s = await session(id)
    expect(s.meta.startedBy).toBe(me.id)
    expect(s.repoPath).toBe(repo)

    const waited = await m.tool("wait_for_sessions", { ids: [id], timeout_seconds: 60 })
    expect(waited.text).toContain(`${id} · "one" · claude`)
    expect(waited.text).toContain("finished its turn")
    expect(waited.text).toContain("Report: wrote one.txt")
    expect(waited.text).toMatch(/A one\.txt/)
    const over = await m.tool("overview")
    expect(over.text).toContain(`## proj (${repo})`)
    expect(over.text).toContain(`${id} · "one"`)
    expect(over.text).toContain("## accounts")

    // the chat is told: the news is its next message, and the chat says so.
    const told = await waitFor(async () =>
      logged().find((l) => typeof l.turn === "string" && l.turn.startsWith("[arco] News on a session you started")),
    )
    expect(told.turn).toContain(`- ${id} "one": finished its turn`)
    expect(told.turn).toContain("It said: Report: wrote one.txt")
    const shown = await waitFor(async () => {
      const r = await arco("agent", "status")
      return r.session ? r : null
    })
    expect(shown.session.id).toBe(me.id)

    // anything else through the arco command; not the daemon itself.
    const ls = await m.tool("run_arco", { args: ["ls"] })
    expect(JSON.parse(ls.text).sessions.some((x: any) => x.id === id)).toBe(true)
    const refused = await m.tool("run_arco", { args: ["daemon", "stop"] })
    expect([refused.isError, refused.text]).toEqual([true, expect.stringContaining("isn't for the arco agent")])
    const nowhere = await m.tool("start_session", { project: "nope", prompt: "x" })
    expect(nowhere.text).toContain("No project nope")

    // its lists say which repository each session works in: a project can hold several.
    expect((await m.tool("list_sessions", { project: "proj" })).text).toContain(`${id} · "one" · claude`)
    expect((await m.tool("list_sessions", { project: "proj" })).text).toContain("· in proj")
    // taken out of arco once its work is over, never while its worktree holds work that isn't committed.
    const kept = await m.tool("remove_session", { id })
    expect([kept.isError, kept.text]).toEqual([true, expect.stringContaining("uncommitted changes")])
    expect(await session(id)).toBeDefined()
    git(s.worktreePath, "add", "-A")
    git(s.worktreePath, "commit", "-qm", "one")
    const removed = await m.tool("remove_session", { id })
    expect([removed.isError, removed.text]).toEqual([false, `Removed ${id}; its branch and commits stay.`])
    expect(await session(id)).toBeUndefined()
    expect(existsSync(s.worktreePath)).toBe(false)
    expect(git(repo, "branch", "--list", s.branch)).toContain(s.branch)
    m.close()
  },
  90000,
)

test.skipIf(!canRun)(
  "--new starts a fresh conversation, and the old one is kept out of the way",
  async () => {
    const fresh = (await arco("agent", "--new")).session
    expect(fresh.id).not.toBe(me.id)
    expect(fresh.meta.orchestrator).toBe(true)
    expect((await session(me.id)).meta.orchestrator).toBe(false)
    expect((await arco("agent", "status")).session.id).toBe(fresh.id)
    await arco("agent", "stop")
  },
  60000,
)

test.skipIf(!canRun)(
  "a project has its own arco agent, in its folder, apart from arco's own",
  async () => {
    const here = (await arco("agent", "--here")).session
    expect(here.id).not.toBe(me.id)
    expect(here).toMatchObject({ title: "arco agent · proj", worktreePath: repo, repoPath: repo })
    expect(here.meta).toMatchObject({ orchestrator: true, transport: "chat", project: repo })
    expect((await arco("agent", "--here")).session.id).toBe(here.id)
    expect((await arco("agent", "status", "--here")).session.id).toBe(here.id)
    // arco's own is still arco's own.
    expect((await arco("agent", "status")).session.id).not.toBe(here.id)
    const said = await arco("agent", "say", "--here", "what is here?")
    expect(said).toMatchObject({ session: here.id, reply: "ok: what is here?" })
    // its instructions name the project.
    const started = logged()
      .filter((l) => l.stream)
      .at(-1)
    const file = started.args[started.args.indexOf("--append-system-prompt-file") + 1]
    expect(readFileSync(file, "utf8")).toContain(`the project at ${repo}`)
    // its notes are arco's, never in the project.
    expect(readFileSync(file, "utf8")).toContain(path.join(home, "agent", "NOTES.md"))
    expect(readFileSync(file, "utf8")).not.toContain("NOTES.md in this folder")
  },
  60000,
)
