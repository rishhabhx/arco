/**
 * arco for agents it didn't start: `arco mcp install` puts an `arcocode` server in each agent's own config (per
 * account where the agent keeps one), leaving the user's entries as they are, and `arco mcp --outside` serves the
 * arco agent's tools to such an agent. a session it starts is the user's, and it hears back by waiting. inside an
 * arco session the outside server lists no tools: that session has arco's own.
 */
import { afterAll, beforeAll, expect, test } from "bun:test"
import path from "node:path"
import os from "node:os"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
const parseToml = (text: string) => Bun.TOML.parse(text)
import { removeWhenFree } from "../../core/test/support/cleanup.ts"
import { MAIN, installFake, isolatedEnv } from "./harness.ts"

const tmp = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "arco-outside-")))
const repo = path.join(tmp, "proj")
const fakeBin = path.join(tmp, "bin")
const win = process.platform === "win32"
const canRun = Boolean(Bun.which("node")) && (!win || Boolean(Bun.which("bash")))
const env = isolatedEnv(tmp, "outside", {
  bin: fakeBin,
  extra: { XDG_CONFIG_HOME: path.join(tmp, "xdgconfig"), GROK_HOME: path.join(tmp, "grok") },
})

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
const git = (cwd: string, ...a: string[]) => Bun.spawnSync(["git", ...a], { cwd, stdout: "pipe" })

/** `arco mcp --outside` as an agent's config runs it, with extra env. */
function mcp(extra: Record<string, string> = {}) {
  const p = Bun.spawn([process.execPath, MAIN, "mcp", "--outside"], {
    env: { ...env, ...extra },
    cwd: tmp,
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

test("arco mcp install adds arcocode to each agent's config and keeps the user's entries; uninstall takes only it", async () => {
  const claudeFile = path.join(env.CLAUDE_CONFIG_DIR!, ".claude.json")
  mkdirSync(path.dirname(claudeFile), { recursive: true })
  writeFileSync(claudeFile, JSON.stringify({ numStartups: 3, mcpServers: { mine: { command: "x" } } }))
  const codexFile = path.join(env.CODEX_HOME!, "config.toml")
  mkdirSync(path.dirname(codexFile), { recursive: true })
  writeFileSync(codexFile, '# mine\nmodel = "gpt"\n\n[mcp_servers.mine]\ncommand = "x"\n')

  for (const agent of ["claude", "codex", "opencode", "antigravity", "grok"]) {
    const r = await arco("mcp", "install", "--agent", agent)
    expect(r.server).toBe("arcocode")
    expect(r.entries).toEqual([expect.objectContaining({ agent, state: "installed", changed: true, error: null })])
  }
  const claude = JSON.parse(readFileSync(claudeFile, "utf8"))
  expect(claude.numStartups).toBe(3)
  expect(claude.mcpServers.mine).toEqual({ command: "x" })
  expect(claude.mcpServers.arcocode).toMatchObject({ type: "stdio" })
  expect(claude.mcpServers.arcocode.args.slice(-2)).toEqual(["mcp", "--outside"])
  expect(existsSync(`${claudeFile}.arco-backup`)).toBe(true)

  const codexText = readFileSync(codexFile, "utf8")
  expect(codexText).toContain("# mine")
  const codex = parseToml(codexText) as any
  expect(codex.mcp_servers.mine.command).toBe("x")
  expect(codex.mcp_servers.arcocode.args.slice(-2)).toEqual(["mcp", "--outside"])
  expect(codex.mcp_servers.arcocode.tool_timeout_sec).toBe(3600)

  const oc = JSON.parse(readFileSync(path.join(tmp, "xdgconfig", "opencode", "opencode.json"), "utf8"))
  expect(oc.mcp.arcocode).toMatchObject({ type: "local", enabled: true })
  expect(oc.mcp.arcocode.command.slice(-2)).toEqual(["mcp", "--outside"])
  const agy = JSON.parse(readFileSync(path.join(env.ARCO_GEMINI_HOME!, "config", "mcp_config.json"), "utf8"))
  expect(agy.mcpServers.arcocode.args.slice(-2)).toEqual(["mcp", "--outside"])
  const grok = parseToml(readFileSync(path.join(tmp, "grok", "config.toml"), "utf8")) as any
  expect(grok.mcp_servers.arcocode.args.slice(-2)).toEqual(["mcp", "--outside"])

  // again: nothing changes.
  const again = await arco("mcp", "install", "--agent", "claude")
  expect(again.entries[0]).toMatchObject({ state: "installed", changed: false })
  expect((await arco("mcp", "status", "--agent", "codex")).entries[0]).toMatchObject({ state: "installed" })

  // an account of its own: its own config gets one too.
  const work = (await arco("account", "add", "claude", "work")).account
  const both = await arco("mcp", "install", "--agent", "claude")
  expect(both.entries).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ file: claudeFile, changed: false }),
      expect.objectContaining({
        account: "claude:work",
        file: path.join(work.profileDir, ".claude.json"),
        changed: true,
      }),
    ]),
  )

  const gone = await arco("mcp", "uninstall", "--agent", "claude")
  expect(gone.entries.find((e: any) => e.file === claudeFile)).toMatchObject({ state: "missing", changed: true })
  const after = JSON.parse(readFileSync(claudeFile, "utf8"))
  expect(after.mcpServers).toEqual({ mine: { command: "x" } })
  await arco("mcp", "uninstall", "--agent", "codex")
  const codexAfter = parseToml(readFileSync(codexFile, "utf8")) as any
  expect(codexAfter.mcp_servers).toEqual({ mine: { command: "x" } })

  // an agent arco can't add itself to.
  const bad = await run("mcp", "install", "--agent", "fx")
  expect(bad.code).toBe(2)
  expect(bad.err).toContain("invalid_arguments")
}, 60000)

test.skipIf(!canRun)(
  "an outside agent runs arco's sessions with the arco agent's tools, and hears back by waiting",
  async () => {
    await arco("project", "add", repo, "--name", "proj")
    const m = mcp()
    const init = await m.call("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "t", version: "1" },
    })
    expect(init.result.serverInfo.name).toBe("arcocode")
    expect(init.result.instructions).toContain("wait_for_sessions")
    const tools = (await m.call("tools/list")).result.tools.map((t: any) => t.name)
    expect(tools).toEqual(expect.arrayContaining(["overview", "start_session", "wait_for_sessions", "merge_session"]))
    expect(tools).not.toContain("move_conversation")
    expect(tools).not.toContain("start_agents")

    const started = await m.tool("start_session", {
      project: "proj",
      prompt: "write one.txt",
      agent: "claude",
      title: "one",
    })
    expect(started.isError).toBe(false)
    expect(started.text).toContain("wait_for_sessions")
    const id = /^Started (\w+)/.exec(started.text)![1]!
    const s = (await arco("ls")).sessions.find((x: any) => x.id === id)
    expect(s.meta.startedVia).toBe("outside")
    expect(s.meta.startedBy).toBeUndefined()

    const waited = await m.tool("wait_for_sessions", { ids: [id], timeout_seconds: 60 })
    expect(waited.text).toContain("finished its turn")
    const over = await m.tool("overview")
    expect(over.text).toContain(`${id} · "one"`)
    // a tool the outside server doesn't have.
    expect((await m.tool("move_conversation", { agent: "codex" })).isError).toBe(true)
    m.close()
    expect(await m.exited).toBe(0)

    // inside an arco session (its own arco server has the tools): none.
    const inside = mcp({ ARCO_SESSION_ID: id })
    expect((await inside.call("tools/list")).result.tools).toEqual([])
    expect((await inside.tool("overview")).isError).toBe(true)
    inside.close()
    await inside.exited
  },
  90000,
)
