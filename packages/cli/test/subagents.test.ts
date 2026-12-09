/**
 * sub-agents end to end, with the stand-in Claude Code (fake-claude.cjs) running the real hooks:
 * research sub-agents work in the parent's checkout and report back; build sub-agents get their own
 * worktree branched from the parent's current files, and their changes are pulled back with a
 * three-way merge (conflicts left marked). the `arco mcp` server is driven over stdio the way an
 * agent drives it.
 */
import { afterAll, beforeAll, expect, test } from "bun:test"
import path from "node:path"
import os from "node:os"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { removeWhenFree } from "../../core/test/support/cleanup.ts"
import { MAIN, installFake, isolatedEnv } from "./harness.ts"
const tmp = mkdtempSync(path.join(os.tmpdir(), "arco-sub-"))
const repo = path.join(tmp, "proj")
const fakeBin = path.join(tmp, "bin")
const home = path.join(tmp, "home")
const win = process.platform === "win32"
const canRun = Boolean(Bun.which("node")) && (!win || Boolean(Bun.which("bash")))

const env: Record<string, string> = isolatedEnv(tmp, "sub", { bin: fakeBin })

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
  if (r.code !== 0) throw new Error(`arco ${args.join(" ")} exited ${r.code}: ${JSON.stringify(r.err ?? r.out)}`)
  return r.out
}
const git = (cwd: string, ...a: string[]) =>
  Bun.spawnSync(["git", ...a], { cwd, stdout: "pipe" })
    .stdout.toString()
    .trim()
const read = (...p: string[]) => readFileSync(path.join(...p), "utf8").replace(/\r\n/g, "\n")
const sessionFile = (id: string, name: string) => path.join(home, "sessions", id, name)

async function idle(id: string, ms = 30000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const s = (await arco("ls")).sessions.find((x: any) => x.id === id)
    if (s?.status === "waiting" && s.meta.turnEndedAt) return s
    await Bun.sleep(300)
  }
  throw new Error(`${id} never finished its turn`)
}

/** `arco mcp` as an agent runs it: newline-delimited JSON-RPC on stdio. */
function mcp(sessionId: string) {
  const p = Bun.spawn([process.execPath, MAIN, "mcp"], {
    env: { ...env, ARCO_SESSION_ID: sessionId },
    cwd: repo,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  })
  let buf = ""
  const waiting = new Map<number, (m: any) => void>()
  const stray: string[] = []
  void (async () => {
    const dec = new TextDecoder()
    for await (const chunk of p.stdout as any) {
      buf += dec.decode(chunk, { stream: true })
      let nl: number
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl)
        buf = buf.slice(nl + 1)
        const m = JSON.parse(line)
        if (typeof m.id === "number" && waiting.has(m.id)) waiting.get(m.id)!(m)
        else stray.push(line)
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
  return {
    call,
    tool,
    stray,
    notify: (method: string) => p.stdin.write(JSON.stringify({ jsonrpc: "2.0", method }) + "\n"),
    close: () => p.stdin.end(),
    exited: p.exited,
  }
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

let parent: any
let research: any
let build: any

test.skipIf(!canRun)(
  "every agent gets the arco tools; research reads the parent's checkout, build branches from its current files",
  async () => {
    parent = (await arco("new", "--agent", "claude", "plan the release")).session
    await idle(parent.id)
    // the parent's MCP config points the arco tools at its own session.
    const cfg = JSON.parse(readFileSync(sessionFile(parent.id, "arco-mcp.json"), "utf8"))
    expect(cfg.mcpServers.arco.args.at(-1)).toBe("mcp")
    expect(cfg.mcpServers.arco.env.ARCO_SESSION_ID).toBe(parent.id)
    // all of arco's tools are allowed but merging a pull request, which Claude Code asks the user about.
    const allow = JSON.parse(readFileSync(sessionFile(parent.id, "claude-settings.json"), "utf8")).permissions.allow
    expect(allow).toEqual(
      expect.arrayContaining(["mcp__arco__start_agents", "mcp__arco__pr_status", "mcp__arco__ci_logs"]),
    )
    expect(allow).not.toContain("mcp__arco__pr_merge")
    expect(allow).not.toContain("mcp__arco")

    // an uncommitted change in the parent's checkout: build sub-agents start from it.
    writeFileSync(path.join(parent.worktreePath, "draft.txt"), "draft\n")
    research = (await arco("spawn", "--parent", parent.id, "--title", "survey", "look at a.txt and report")).sessions[0]
    build = (await arco("spawn", "--parent", parent.id, "--build", "--title", "maker", "write c.txt")).sessions[0]
    expect(research.parentId).toBe(parent.id)
    expect(research.worktreePath).toBe(parent.worktreePath)
    expect(research.meta).toMatchObject({ role: "research", depth: 1 })
    expect(JSON.parse(readFileSync(sessionFile(research.id, "claude-settings.json"), "utf8")).permissions.deny).toEqual(
      ["Edit", "Write", "NotebookEdit"],
    )
    expect(build.worktreePath).not.toBe(parent.worktreePath)
    expect(build.meta).toMatchObject({ role: "build", depth: 1 })
    expect(existsSync(path.join(build.worktreePath, "draft.txt"))).toBe(true)
    expect(read(sessionFile(build.id, "claude-settings.json"))).not.toContain('"deny"')

    // the prompt says who started it and how its answer is used.
    expect(build.prompt).toContain(`arco session ${parent.id}`)
    expect(build.prompt).toContain("write c.txt")
  },
  30000,
)

test.skipIf(!canRun)(
  "wait returns when they're done, with each one's final message and changes",
  async () => {
    const w = await arco("wait", "--parent", parent.id, "--timeout", "60")
    expect(w.timedOut).toBe(false)
    const byId = Object.fromEntries(w.agents.map((a: any) => [a.id, a]))
    expect(byId[research.id]).toMatchObject({
      state: "finished",
      role: "research",
      message: { text: "Report: looked around, changed nothing", source: "hook" },
    })
    expect(byId[build.id]).toMatchObject({
      state: "finished",
      role: "build",
      message: { text: "Report: wrote c.txt", source: "hook" },
    })
    expect(byId[build.id].changes.files.map((f: any) => f.path)).toEqual(["c.txt"])
    // reported once: a second wait has nothing new.
    expect((await arco("wait", "--parent", parent.id, "--timeout", "5")).agents).toEqual([])
    // research sub-agents don't count as a second agent editing the parent's checkout.
    const conflicts = await arco("conflicts")
    expect(JSON.stringify(conflicts.reports.map((r: any) => r.shared))).not.toContain(research.id)
  },
  90000,
)

test.skipIf(!canRun)(
  "pull merges a build sub-agent's changes into the parent's checkout, uncommitted",
  async () => {
    const before = git(parent.worktreePath, "status", "--porcelain")
    const r = await arco("pull", build.id)
    expect(r.status).toBe("applied")
    expect(r.files.map((f: any) => f.path)).toEqual(["c.txt"])
    expect(read(parent.worktreePath, "c.txt")).toBe("c.txt\n")
    expect(read(parent.worktreePath, "draft.txt")).toBe("draft\n")
    // nothing committed or staged in the parent: c.txt is just a new untracked file.
    expect(git(parent.worktreePath, "diff", "--cached", "--name-only")).toBe("")
    expect(git(parent.worktreePath, "status", "--porcelain")).toContain("?? c.txt")
    expect(before).not.toContain("c.txt")
    // pulling again brings only what changed since: nothing.
    expect((await arco("pull", build.id)).status).toBe("nothing")
    const research = await run("pull", (await arco("ls")).sessions.find((s: any) => s.meta.role === "research").id)
    expect(research.code).toBe(1)
    expect(research.err.reason).toBe("invalid_state")
  },
  60000,
)

test.skipIf(!canRun)(
  "the MCP server: tools, a follow-up, a conflicting pull left marked",
  async () => {
    const m = mcp(parent.id)
    const init = await m.call("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "0" },
    })
    expect(init.result.protocolVersion).toBe("2025-06-18")
    expect(init.result.serverInfo.name).toBe("arco")
    expect(init.result.instructions).toContain("sub-agents")
    m.notify("notifications/initialized")
    const tools = (await m.call("tools/list")).result.tools.map((t: any) => t.name)
    expect(tools).toEqual([
      "start_agents",
      "list_accounts",
      "wait",
      "get_result",
      "send_message",
      "pull_changes",
      "list_agents",
      "stop_agent",
      "move_conversation",
      "pr_status",
      "ci_logs",
      "ci_rerun",
      "pr_update_branch",
      "pr_merge",
    ])
    expect((await m.call("nope")).error.code).toBe(-32601)

    const list = await m.tool("list_agents")
    expect(list.text).toContain(`${research.id} · research · claude`)
    expect(list.text).toContain(`${build.id} · build · claude`)
    expect((await m.tool("get_result", { id: build.id })).text).toContain("Report: wrote c.txt")

    // the parent edits a.txt; the build sub-agent is asked to rewrite it too.
    writeFileSync(path.join(parent.worktreePath, "a.txt"), "parent\n")
    const sent = await m.tool("send_message", { id: build.id, message: "write a.txt" })
    expect(sent.isError).toBe(false)
    const waited = await m.tool("wait", { ids: [build.id], timeout_seconds: 60 })
    expect(waited.text).toContain("Report: wrote a.txt")
    expect(waited.text).toContain("a.txt")
    const pulled = await m.tool("pull_changes", { id: build.id })
    expect(pulled.text).toContain("conflicted")
    const merged = read(parent.worktreePath, "a.txt")
    expect(merged).toContain("<<<<<<<")
    expect(merged).toContain("parent")
    expect(merged).toContain("a.txt")

    // someone else's session isn't yours to drive; errors come back as tool errors.
    const other = await m.tool("get_result", { id: parent.id })
    expect(other.isError).toBe(true)
    expect(m.stray).toEqual([])
    m.close()
    expect(await m.exited).toBe(0)
  },
  90000,
)

test.skipIf(!canRun)(
  "sub-agents nest two levels deep; the last level gets no arco tools",
  async () => {
    const child = (await arco("spawn", "--parent", build.id, "look around")).sessions[0]
    expect(child.meta.depth).toBe(2)
    expect(child.prompt).toContain("Don't start sub-agents of your own.")
    expect(existsSync(sessionFile(child.id, "arco-mcp.json"))).toBe(false)
    const deeper = await run("spawn", "--parent", child.id, "look further")
    expect(deeper.code).toBe(1)
    expect(deeper.err.reason).toBe("too_deep")
    // not in a session and no parent: a usage error.
    const lost = await run("spawn", "anything")
    expect(lost.code).toBe(2)
    expect(lost.err.reason).toBe("missing_argument")
    await arco("wait", child.id, "--timeout", "60")
  },
  90000,
)

test.skipIf(!canRun)(
  "a turn that fails on an API error says so; a passing error is tried once more; the plan's limit makes it limited",
  async () => {
    const other = (await arco("new", "--agent", "claude", "--title", "errors", "plan")).session
    await idle(other.id)
    const spawn = async (task: string) => (await arco("spawn", "--parent", other.id, task)).sessions[0]
    const [passing, broken, spent] = [
      await spawn("look around [overloaded]"),
      await spawn("check [badkey]"),
      await spawn("check [5h]"),
    ]
    const session = async (id: string) => (await arco("ls")).sessions.find((s: any) => s.id === id)

    // an overloaded server: arco says when it'll ask the agent to go on, and meanwhile it's running.
    const pending = await (async () => {
      for (const end = Date.now() + 20000; Date.now() < end; await Bun.sleep(300)) {
        const s = await session(passing.id)
        if (s?.meta.turnFailed) return s
      }
      throw new Error("the failed turn never showed")
    })()
    expect(pending.meta.turnFailed).toMatchObject({
      error: "overloaded",
      message: "529 Overloaded. Please try again in 10 seconds. · API Error: 529 Overloaded",
    })
    expect(pending.meta.turnFailed.retryAt - pending.meta.turnFailed.at).toBe(10000)
    expect(pending.attention).toBeNull()

    const w = await arco("wait", "--parent", other.id, passing.id, broken.id, spent.id, "--timeout", "60")
    const state = (id: string) => w.agents.find((a: any) => a.id === id)
    // tried again once, and that turn went through.
    expect(state(passing.id)).toMatchObject({
      state: "finished",
      error: null,
      message: { text: "Report: looked around, changed nothing", source: "hook" },
    })
    expect((await session(passing.id)).meta.turnFailed).toBeNull()
    // a bad key isn't tried again: it needs a person.
    expect(state(broken.id)).toMatchObject({ state: "failed", error: "API Error: Invalid API key · Please run /login" })
    expect((await session(broken.id)).attention).toBe("error")
    // the plan's limit: limited, as the agent said it.
    expect(state(spent.id).state).toBe("limited")
    expect((await session(spent.id)).meta.lastError).toContain("5-hour limit")

    // asked again, a failed one takes the work and the failure is behind it.
    const before = Number((await session(broken.id)).meta.turnEndedAt)
    await arco("send", broken.id, "look around")
    let again: any
    for (
      const end = Date.now() + 20000;
      Date.now() < end && !(Number(again?.meta.turnEndedAt) > before);
      await Bun.sleep(300)
    )
      again = await session(broken.id)
    expect([again.status, again.meta.turnFailed, again.attention]).toEqual(["waiting", null, null])
    for (const s of [passing, broken, spent, other]) await arco("stop", s.id)
  },
  90000,
)

test.skipIf(!canRun)(
  "a sub-agent runs on the account it's given; one at its limit is said so, and auto passes it over",
  async () => {
    // the test before hit the plan's limit on claude:default.
    await arco("account", "add", "claude", "work")
    const other = (await arco("new", "--agent", "claude", "--title", "accounts", "plan")).session
    await idle(other.id)
    const m = mcp(other.id)
    await m.call("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "t", version: "0" },
    })
    const accounts = (await m.tool("list_accounts")).text
    expect(accounts).toMatch(/claude:default \(default\) · claude · .*at its limit until/)
    expect(accounts).toMatch(/claude:work · claude · (?!.*at its limit)/)

    const started = await m.tool("start_agents", { agents: [{ task: "look around", account: "claude:work" }] })
    expect(started.isError).toBe(false)
    const mine = (await arco("ls")).sessions.filter((s: any) => s.parentId === other.id)
    expect(mine.map((s: any) => [s.agent, s.accountId])).toEqual([["claude", "claude:work"]])
    // an account names its agent: another agent can't run on it.
    const wrong = await m.tool("start_agents", { agents: [{ task: "x", agent: "codex", account: "claude:work" }] })
    expect([wrong.isError, wrong.text]).toEqual([true, expect.stringContaining("claude account")])
    expect((await m.tool("start_agents", { agents: [{ task: "x", account: "nope" }] })).text).toContain(
      "No account nope",
    )
    m.close()

    // auto: the account at its limit is passed over.
    const auto = (await arco("new", "--agent", "claude", "--account", "auto", "--title", "auto", "look")).session
    expect(auto.accountId).toBe("claude:work")
    for (const s of [...mine, auto, other]) await arco("stop", s.id)
  },
  90000,
)

test("Codex and OpenCode get the arco tools and their role's limits in their own config", async () => {
  const { ADAPTERS } = await import("../../core/src/agents/adapters.ts")
  const base = {
    sessionId: "s1",
    sessionDir: tmp,
    cwd: tmp,
    prompt: "p",
    resumeId: null,
    newAgentSessionId: null,
    account: null,
    selfArgv: ["arco"],
    hookArgv: ["arco"],
    model: null,
    effort: null,
    repoPath: null,
  }
  // a Windows path: its backslash must be escaped in the TOML string.
  const winHome = ["C:", "x y"].join(String.fromCharCode(92))
  const mcp = { argv: ["arco", "mcp"], env: { ARCO_SESSION_ID: "s1", ARCO_HOME: winHome } }
  const codex = ADAPTERS.codex.launch({ ...base, role: "research", mcp }).argv
  expect(codex).toContain('mcp_servers.arco.command="arco"')
  expect(codex).toContain('mcp_servers.arco.args=["mcp"]')
  expect(codex).toContain(`mcp_servers.arco.env.ARCO_HOME=${JSON.stringify(winHome)}`)
  expect(JSON.stringify(winHome)).toContain(String.fromCharCode(92, 92))
  expect(codex).toContain('mcp_servers.arco.default_tools_approval_mode="approve"')
  expect(codex.join(" ")).toContain("-s read-only")
  // a sub-agent works where its parent already does: no trust prompt.
  expect(codex.some((a) => a.startsWith("projects="))).toBe(true)
  expect(ADAPTERS.codex.launch({ ...base, role: "build", mcp: null }).argv.join(" ")).not.toContain("read-only")
  const oc = JSON.parse(
    ADAPTERS.opencode.launch({ ...base, model: "opencode/x", role: "research", mcp }).env.OPENCODE_CONFIG_CONTENT!,
  )
  expect(oc).toEqual({
    model: "opencode/x",
    mcp: { arco: { type: "local", command: ["arco", "mcp"], environment: mcp.env, enabled: true } },
    permission: { edit: "deny" },
  })
  expect(ADAPTERS.opencode.launch({ ...base, mcp: null }).env.OPENCODE_CONFIG_CONTENT).toBeUndefined()
})
