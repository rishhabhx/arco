/**
 * Antigravity (agy) and Grok Build (grok) end to end, with stand-ins (fake-agy.cjs, fake-grok.cjs)
 * that run the hooks they find in their own config files the way the real CLIs do. arco's entries sit
 * beside the user's own (which stay as they were), status and the last message come from those
 * hooks, sessions resume, sub-agents work, and outside arco's sessions the hook and the tools do
 * nothing. The user's home is a temp folder.
 */
import { afterAll, beforeAll, expect, test } from "bun:test"
import path from "node:path"
import os from "node:os"
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { removeWhenFree } from "../../core/test/support/cleanup.ts"
import { envWithBin } from "./env.ts"
import { setTomlTable } from "../../core/src/agentconfig.ts"

const MAIN = path.resolve(import.meta.dir, "../src/main.ts")
const tmp = mkdtempSync(path.join(os.tmpdir(), "arco-agy-"))
const repo = path.join(tmp, "proj")
const fakeBin = path.join(tmp, "bin")
const home = path.join(tmp, "home")
const userHome = path.join(tmp, "user")
const gemini = path.join(userHome, ".gemini", "config")
const launchLog = path.join(tmp, "agy-launches.jsonl")
const grokDir = path.join(userHome, ".grok")
const grokLog = path.join(tmp, "grok-launches.jsonl")
const acpHome = path.join(tmp, "acp")
const win = process.platform === "win32"
const canRun = Boolean(Bun.which("node")) && (!win || Boolean(Bun.which("bash")))

const env: Record<string, string> = {
  ...envWithBin(fakeBin),
  HOME: userHome,
  USERPROFILE: userHome,
  ARCO_HOME: home,
  // Skills of the machine's own stay out of it (Claude launches link them).
  ARCO_AGENTS_DIR: path.join(home, "agents"),
  ARCO_SOCKET: win ? `\\\\.\\pipe\\arco-agy-${process.pid}` : path.join(tmp, "s.sock"),
  ARCO_SELF: JSON.stringify([process.execPath, MAIN]),
  ARCO_WATCH: "0",
  FAKE_AGY_LOG: launchLog,
  FAKE_GROK_LOG: grokLog,
  FAKE_ACP_HOME: acpHome,
}
delete env.ARCO_SESSION_ID
delete env.ARCO_TOOLS
delete env.GROK_HOME

const MINE = { Stop: [{ type: "command", command: "echo mine", timeout: 5 }] }
const THEIRS = { command: "their-server", args: ["--stdio"] }
const GROK_CONFIG = `# my grok settings
[ui]
permission_mode = "ask"

[mcp_servers.theirs]
command = "their-server" # keep this comment
`

async function run(args: string[], extra: Record<string, string> = {}, stdin?: string) {
  const p = Bun.spawn([process.execPath, MAIN, ...args], {
    env: { ...env, ...extra },
    cwd: repo,
    stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin),
    stdout: "pipe",
    stderr: "pipe",
  })
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  return { code, out, err }
}
async function arco(...args: string[]) {
  const r = await run([...args, "--json"])
  if (r.code !== 0) throw new Error(`arco ${args.join(" ")} exited ${r.code}: ${r.err || r.out}`)
  return r.out.trim() ? JSON.parse(r.out) : null
}
const git = (cwd: string, ...a: string[]) =>
  Bun.spawnSync(["git", ...a], { cwd, stdout: "pipe" })
    .stdout.toString()
    .trim()
const json = (...p: string[]) => JSON.parse(readFileSync(path.join(...p), "utf8"))
const logged = (file: string): any[] =>
  existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : []
const launches = () => logged(launchLog)

async function until<T>(what: string, get: () => Promise<T | null | undefined | false>, ms = 30000): Promise<T> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const v = await get()
    if (v) return v
    await Bun.sleep(300)
  }
  throw new Error(`timed out waiting for ${what}`)
}
const session = async (id: string) => (await arco("ls")).sessions.find((x: any) => x.id === id)
const idle = (id: string) =>
  until(`${id} to finish its turn`, async () => {
    const s = await session(id)
    return s?.status === "waiting" && s.meta.turnEndedAt ? s : null
  })

beforeAll(() => {
  mkdirSync(repo, { recursive: true })
  git(repo, "init", "-q", "-b", "main")
  git(repo, "config", "user.email", "t@example.com")
  git(repo, "config", "user.name", "t")
  writeFileSync(path.join(repo, "a.txt"), "a\n")
  git(repo, "add", "-A")
  git(repo, "commit", "-qm", "init")
  // The user's own agy config, which arco must leave as it is.
  mkdirSync(gemini, { recursive: true })
  writeFileSync(path.join(gemini, "hooks.json"), JSON.stringify({ mine: MINE }, null, 2))
  writeFileSync(path.join(gemini, "mcp_config.json"), JSON.stringify({ mcpServers: { theirs: THEIRS } }, null, 2))
  // agy's own settings: the user trusts the repo and allows a command.
  mkdirSync(path.join(userHome, ".gemini", "antigravity-cli"), { recursive: true })
  writeFileSync(
    path.join(userHome, ".gemini", "antigravity-cli", "settings.json"),
    JSON.stringify({
      trustedWorkspaces: [repo],
      permissions: { allow: ["command(git status)"] },
      colorScheme: "terminal",
    }),
  )
  mkdirSync(fakeBin, { recursive: true })
  for (const name of ["agy", "grok"]) {
    copyFileSync(path.join(import.meta.dir, "fakes", `fake-${name}.cjs`), path.join(fakeBin, `fake-${name}.cjs`))
    if (win) writeFileSync(path.join(fakeBin, `${name}.cmd`), `@ECHO off\r\nnode "%dp0%\\fake-${name}.cjs" %*\r\n`)
    else {
      writeFileSync(path.join(fakeBin, name), `#!/bin/sh\nexec node "${path.join(fakeBin, `fake-${name}.cjs`)}" "$@"\n`)
      chmodSync(path.join(fakeBin, name), 0o755)
    }
  }
  // fx speaks ACP: the stand-in ACP agent plays it.
  mkdirSync(acpHome, { recursive: true })
  copyFileSync(path.join(import.meta.dir, "fakes", "fake-acp-agent.cjs"), path.join(fakeBin, "fake-acp-agent.cjs"))
  if (win) writeFileSync(path.join(fakeBin, "fx.cmd"), `@ECHO off\r\nnode "%dp0%\\fake-acp-agent.cjs" %*\r\n`)
  else {
    writeFileSync(path.join(fakeBin, "fx"), `#!/bin/sh\nexec node "${path.join(fakeBin, "fake-acp-agent.cjs")}" "$@"\n`)
    chmodSync(path.join(fakeBin, "fx"), 0o755)
  }
  // The user's own grok config, with comments and a server of theirs.
  mkdirSync(grokDir, { recursive: true })
  writeFileSync(path.join(grokDir, "config.toml"), GROK_CONFIG)
})

afterAll(async () => {
  await run(["daemon", "stop"])
  await Bun.sleep(500)
  await removeWhenFree(tmp)
}, 30000)

let first: any

test.skipIf(!canRun)(
  "an Antigravity session reports through arco's entry in agy's global hooks, beside the user's own",
  async () => {
    const s = (
      await arco(
        "new",
        "--agent",
        "antigravity",
        "--title",
        "first agy",
        "--model",
        "gemini-4-flash",
        "--effort",
        "low",
        "write g.txt",
      )
    ).session
    const done = await idle(s.id)
    first = done
    expect(done.agentSessionId).toMatch(/^0a1b2c3d-/)
    expect(done.meta.lastMessage).toBe("Report: wrote g.txt")
    expect(existsSync(path.join(done.worktreePath, "g.txt"))).toBe(true)
    // Tokens come from the transcript; the plan's limits from `agy usage`, read after the turn.
    const used = await until(
      "the plan's limits",
      async () => (await session(s.id))?.meta.usage?.limits && (await session(s.id)),
    )
    expect(used.meta.usage.tokens).toEqual({ input: 1200, output: 34, cacheRead: 800, cacheWrite: 0, reasoning: 0 })
    expect(used.meta.usage.tokensSource).toBe("reported")
    expect(used.meta.usage.model).toBe("gemini-4-flash")
    expect(used.meta.usage.limits).toEqual([
      { name: "Gemini weekly", usedPercent: 25, windowMinutes: 10080, resetsAt: Date.parse("2030-01-01T00:00:00Z") },
    ])

    const launch = launches().find((l) => l.session === s.id)
    expect(launch.args).toEqual([
      "--settings",
      path.join(home, "sessions", s.id, "agy-settings.json"),
      "--model",
      "gemini-4-flash",
      "--effort",
      "low",
      "-i",
      "write g.txt",
    ])
    expect(launch.arcoTools).toBe("1")
    // Session settings carry the user's own: the trusted repo's worktree is trusted too, their allow
    // rule stays, and the arco tools run without asking.
    expect(launch.settings.trustedWorkspaces).toEqual([repo, done.worktreePath])
    expect(launch.settings.permissions).toEqual({ allow: ["command(git status)", "mcp(arco/*)"], deny: [] })
    expect(launch.settings.artifactReviewPolicy).toBeUndefined()

    // arco's entries sit beside the user's, which are unchanged; the files were backed up first.
    const hooks = json(gemini, "hooks.json")
    expect(hooks.mine).toEqual(MINE)
    expect(Object.keys(hooks.arco)).toEqual(["SessionStart", "PreInvocation", "Stop"])
    expect(hooks.arco.Stop[0].command).toEndWith("hook antigravity Stop")
    const mcp = json(gemini, "mcp_config.json")
    expect(mcp.mcpServers.theirs).toEqual(THEIRS)
    expect(mcp.mcpServers.arco.args.at(-1)).toBe("mcp")
    expect(json(gemini, "hooks.json.arco-backup")).toEqual({ mine: MINE })
    expect(json(gemini, "mcp_config.json.arco-backup")).toEqual({ mcpServers: { theirs: THEIRS } })

    // Resuming continues the same conversation.
    await arco("stop", s.id)
    await until("the session to stop", async () =>
      ["stopped", "exited", "failed"].includes((await session(s.id))?.status),
    )
    await arco("resume", s.id)
    const again = await until("the resumed launch", async () => launches().filter((l) => l.session === s.id)[1])
    expect(again.args.slice(2)).toEqual([
      "--model",
      "gemini-4-flash",
      "--effort",
      "low",
      "--conversation",
      done.agentSessionId,
    ])
  },
  60000,
)

test.skipIf(!canRun)(
  "Antigravity sub-agents: research can't write, nobody waits on their plans, and the deepest level gets no tools",
  async () => {
    if (!first) throw new Error("needs the first test")
    const child = (await arco("spawn", "--parent", first.id, "--agent", "antigravity", "look at a.txt")).sessions[0]
    const w = await arco("wait", "--parent", first.id, "--timeout", "60")
    const report = w.agents.find((r: any) => r.id === child.id)
    expect(report.message.text).toBe("Report: looked around, changed nothing")
    const launch = launches().find((l) => l.session === child.id)
    expect(launch.args[0]).toBe("--settings")
    expect(launch.args[2]).toBe("-i")
    expect(launch.arcoTools).toBe("1")
    expect(launch.settings.permissions.deny).toEqual(["write_file(*)"])
    expect(launch.settings.artifactReviewPolicy).toBe("always-proceed")

    // A sub-agent of a sub-agent is the last level: no tools for it. A build sub-agent keeps agy's
    // auto mode, which the user hasn't changed: it edits without asking and runs safe commands.
    const grandchild = (await arco("spawn", "--parent", child.id, "--agent", "antigravity", "--build", "write h.txt"))
      .sessions[0]
    await idle(grandchild.id)
    const deep = launches().find((l) => l.session === grandchild.id)
    expect(deep.args).not.toContain("--mode")
    expect(deep.arcoTools).toBe("0")
    // No tools, so no rule for them; its own worktree is trusted (its parent works on this repo).
    expect(deep.settings.permissions).toBeUndefined()
    expect(deep.settings.trustedWorkspaces.at(-1)).toBe(deep.cwd)

    // A user who starts agy in another mode: build sub-agents still edit without asking.
    const settingsFile = path.join(userHome, ".gemini", "antigravity-cli", "settings.json")
    const before = readFileSync(settingsFile, "utf8")
    writeFileSync(settingsFile, JSON.stringify({ ...JSON.parse(before), agentMode: "" }))
    try {
      const other = (await arco("spawn", "--parent", child.id, "--agent", "antigravity", "--build", "write i.txt"))
        .sessions[0]
      await idle(other.id)
      expect(
        launches()
          .find((l) => l.session === other.id)
          .args.slice(2, 4),
      ).toEqual(["--mode", "accept-edits"])
    } finally {
      writeFileSync(settingsFile, before)
    }
  },
  90000,
)

test.skipIf(!canRun)(
  "a permission prompt in the middle of an Antigravity turn shows as one",
  async () => {
    const s = (await arco("new", "--agent", "antigravity", "--title", "asks", "ask before running, then write p.txt"))
      .session
    await until("the permission prompt", async () => {
      const x = await session(s.id)
      return x?.status === "waiting" && x.attention === "permission" ? x : null
    })
    await arco("send", s.id, "--keys", "\r")
    const done = await idle(s.id)
    expect(done.attention).toBeNull()
    expect(done.meta.lastMessage).toBe("Report: wrote p.txt")
    expect(existsSync(path.join(done.worktreePath, "p.txt"))).toBe(true)
  },
  60000,
)

test.skipIf(!canRun)("outside arco's sessions the hook and the tools do nothing", async () => {
  // The hook returns at once, silently, without a daemon round trip.
  const h = await run(["hook", "antigravity", "Stop"], {}, JSON.stringify({ conversationId: "x" }))
  expect(h.code).toBe(0)
  expect(h.out).toBe("")

  const lines = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
  ]
    .map((m) => JSON.stringify(m))
    .join("\n")
  for (const extra of [{}, { ARCO_SESSION_ID: first?.id ?? "abc123", ARCO_TOOLS: "0" }]) {
    const r = await run(["mcp"], extra, lines + "\n")
    const replies = r.out
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l))
    expect(replies.find((m) => m.id === 2).result.tools).toEqual([])
    expect(replies.find((m) => m.id === 1).result.instructions).toBeUndefined()
  }
})

test.skipIf(!canRun)("Antigravity runs with the user's normal login only", async () => {
  const r = await run(["account", "add", "antigravity", "work", "--json"])
  expect(r.code).toBe(1)
  expect(JSON.parse(r.err.trim().split("\n").pop()!).reason).toBe("unsupported")
})

let grokFirst: any

test.skipIf(!canRun)(
  "a Grok Build session reports through arco's own hooks file, and its MCP table sits beside the user's config",
  async () => {
    const s1 = (await arco("new", "--agent", "grok", "--title", "first grok", "--model", "grok-5-mini", "write k.txt"))
      .session
    const done = await idle(s1.id)
    grokFirst = done
    const launch = logged(grokLog).find((l) => l.session === s1.id)
    expect(done.agentSessionId).toMatch(/^[0-9a-f-]{36}$/)
    // arco's own tools are allowed up front: grok's auto-review can't judge MCP tools and would ask.
    expect(launch.args).toEqual([
      "--model",
      "grok-5-mini",
      "--allow",
      "MCPTool(arco__*)",
      "--session-id",
      done.agentSessionId,
      "write k.txt",
    ])
    expect(launch.arcoTools).toBe("1")
    expect(launch.folderTrust).toBeNull()
    expect(existsSync(path.join(done.worktreePath, "k.txt"))).toBe(true)
    // Its tokens and cost as grok keeps them (input counts the cached tokens; cost in 1e-10 USD ticks).
    expect(done.meta.usage).toMatchObject({
      model: "grok-5-mini",
      tokens: { input: 1200, output: 300, cacheRead: 800, cacheWrite: 0, reasoning: 50 },
      tokensSource: "reported",
      costUSD: 0.0025,
      costSource: "reported",
    })

    // Each entry is arco itself with its arguments, which grok starts directly (no shell to quote for).
    const hooks = json(grokDir, "hooks", "arco.json")
    expect(Object.keys(hooks.hooks)).toEqual([
      "SessionStart",
      "UserPromptSubmit",
      "Stop",
      "StopFailure",
      "StopCancelled",
      "Notification",
    ])
    expect(hooks.hooks.Stop[0].hooks[0]).toEqual({
      type: "command",
      command: process.execPath,
      args: [MAIN, "hook", "grok", "Stop"],
      timeout: 10,
    })
    expect(done.meta.lastMessage).toBe("Report: wrote k.txt")

    // The user's config keeps its comments, settings and server; arco's table is added once.
    const toml = readFileSync(path.join(grokDir, "config.toml"), "utf8")
    expect(toml.startsWith(GROK_CONFIG)).toBe(true)
    expect(toml.split("[mcp_servers.arco]").length).toBe(2)
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the config holds the variable unexpanded
    expect(toml).toContain('ARCO_SESSION_ID = "${ARCO_SESSION_ID}"')
    expect(readFileSync(path.join(grokDir, "config.toml.arco-backup"), "utf8")).toBe(GROK_CONFIG)

    // Resuming continues the same session; the config isn't written twice.
    await arco("stop", s1.id)
    await until("the session to stop", async () =>
      ["stopped", "exited", "failed"].includes((await session(s1.id))?.status),
    )
    await arco("resume", s1.id)
    const again = await until("the resumed launch", async () => logged(grokLog).filter((l) => l.session === s1.id)[1])
    expect(again.args).toEqual([
      "--model",
      "grok-5-mini",
      "--allow",
      "MCPTool(arco__*)",
      "--resume",
      done.agentSessionId,
    ])
    expect(readFileSync(path.join(grokDir, "config.toml"), "utf8")).toBe(toml)
  },
  60000,
)

test.skipIf(!canRun)(
  "a Grok Build research sub-agent runs in a read-only sandbox, without a folder-trust prompt, and its answer comes from its Stop hook",
  async () => {
    if (!grokFirst) throw new Error("needs the grok session")
    const child = (await arco("spawn", "--parent", grokFirst.id, "--agent", "grok", "look at a.txt")).sessions[0]
    const w = await arco("wait", "--parent", grokFirst.id, child.id, "--timeout", "60")
    const report = w.agents.find((r: any) => r.id === child.id)
    expect(report.state).toBe("finished")
    expect(report.message).toEqual({ text: "Report: looked around, changed nothing", source: "hook" })
    const launch = logged(grokLog).find((l) => l.session === child.id)
    expect(launch.args.slice(0, 2)).toEqual(["--sandbox", "read-only"])
    // It works where its parent does: grok's folder trust is skipped for this run only.
    expect(launch.folderTrust).toBe("0")
  },
  60000,
)

test.skipIf(!canRun)(
  "a Grok Build permission prompt shows until it is answered, though no hook says it was",
  async () => {
    if (!grokFirst) throw new Error("needs the grok session")
    const id = grokFirst.id
    await arco("send", id, "wait for them [ask]")
    await until("the permission prompt", async () => (await session(id)).attention === "permission")
    // A number key picks the answer (no Enter); the prompt goes and the turn carries on.
    await arco("send", id, "--keys", "3")
    await until("the answer to be seen", async () => {
      const s = await session(id)
      return s.status === "working" && s.attention === null
    })
    await until(
      "the turn to end",
      async () => (await session(id)).meta.lastMessage === "Report: looked around, changed nothing",
    )
  },
  60000,
)

test.skipIf(!canRun)(
  "a Grok Build turn cut short still ends; one that fails on the plan's usage limit makes it limited",
  async () => {
    if (!grokFirst) throw new Error("needs the grok session")
    // An interrupt ends the turn with StopCancelled, not Stop.
    const before = Number((await session(grokFirst.id)).meta.turnEndedAt)
    await arco("send", grokFirst.id, "take a look [interrupt]")
    await until("the cut-short turn to end", async () => {
      const s = await session(grokFirst.id)
      return s.status === "waiting" && Number(s.meta.turnEndedAt) > before
    })

    const child = (await arco("spawn", "--parent", grokFirst.id, "--agent", "grok", "look around [limit]")).sessions[0]
    const w = await arco("wait", "--parent", grokFirst.id, child.id, "--timeout", "60")
    expect(w.agents.find((r: any) => r.id === child.id).state).toBe("limited")
    const s = await session(child.id)
    expect(s.meta).toMatchObject({ blocker: "usage limit", blockerFrom: "hook" })
    expect(s.meta.lastError).toContain("usage limit")
    // Asked again, it takes the prompt, and the limit is lifted until it says so again.
    await arco("send", child.id, "look again")
    await until("the limit to lift", async () => (await session(child.id)).meta.blocker === null)

    // A per-minute rate limit passes: arco will ask it to go on in a minute, so it's still running.
    const busy = (await arco("spawn", "--parent", grokFirst.id, "--agent", "grok", "look around [rate]")).sessions[0]
    const failed = await until("the failed turn", async () => (await session(busy.id))?.meta.turnFailed)
    expect(failed).toMatchObject({ error: "rate_limit", message: expect.stringContaining("Requests per Minute") })
    expect(failed.retryAt - failed.at).toBe(60000)
    const r = await run(["wait", "--parent", grokFirst.id, busy.id, "--timeout", "1", "--json"])
    const quick = JSON.parse(r.out)
    expect([r.code, quick.timedOut, quick.agents[0].state]).toEqual([1, true, "running"])
    await arco("stop", busy.id)
  },
  60000,
)

test.skipIf(!canRun)(
  "Grok's sign-in and model list come from `grok models`; its account from the login it keeps",
  async () => {
    const grok = async () =>
      (await arco("account", "ls", "--refresh")).accounts.find((a: any) => a.id === "grok:default")
    expect((await grok()).status).toMatchObject({ signedIn: false, email: null, source: "grok models" })
    writeFileSync(
      path.join(grokDir, "auth.json"),
      JSON.stringify({ "https://auth.x.ai::client": { email: "me@example.com", auth_mode: "oidc" } }),
    )
    expect((await grok()).status).toMatchObject({ signedIn: true, method: "grok.com", email: "me@example.com" })
    // Its listing: a login line and the default first, then one model per line.
    expect((await arco("settings", "models", "grok")).models.models.map((m: any) => m.id)).toEqual([
      "grok-5-code",
      "grok-5-mini",
    ])
    const out = await arco("account", "logout", "grok:default")
    expect([out.session, out.status.signedIn]).toEqual([null, false])
    expect(existsSync(path.join(grokDir, "auth.json"))).toBe(false)
  },
  30000,
)

test("arco's TOML table is replaced in place, comments and other tables kept, and removed cleanly", () => {
  const file = path.join(tmp, "t.toml")
  const before =
    '# top\r\n[a]\r\nx = 1 # note\r\n\r\n[mcp_servers.arco]\r\ncommand = "old"\r\n\r\n[mcp_servers.arco.env]\r\nK = "v"\r\n\r\n[b]\r\ny = 2\r\n'
  writeFileSync(file, before)
  expect(setTomlTable(file, "mcp_servers.arco", ['command = "new"'])).toBe(true)
  expect(readFileSync(file, "utf8")).toBe(
    '# top\r\n[a]\r\nx = 1 # note\r\n\r\n[mcp_servers.arco]\r\ncommand = "new"\r\n\r\n[b]\r\ny = 2\r\n',
  )
  expect(setTomlTable(file, "mcp_servers.arco", ['command = "new"'])).toBe(false)
  expect(setTomlTable(file, "mcp_servers.arco", null)).toBe(true)
  expect(readFileSync(file, "utf8")).toBe("# top\r\n[a]\r\nx = 1 # note\r\n\r\n[b]\r\ny = 2\r\n")
  // A file that isn't valid TOML is left alone.
  writeFileSync(file, "[a\nbroken")
  expect(() => setTomlTable(file, "mcp_servers.arco", ['command = "x"'])).toThrow(/isn't valid TOML/)
  expect(readFileSync(file, "utf8")).toBe("[a\nbroken")
})

test.skipIf(!canRun)(
  "arco's grok entries are there only while it runs grok, unless installed to stay",
  async () => {
    const hooksFile = path.join(grokDir, "hooks", "arco.json")
    const stopAll = async () => {
      const live = (await arco("ls")).sessions.filter((s: any) => s.agent === "grok" && s.pid)
      for (const s of live) await arco("stop", s.id)
      await until(
        "grok sessions to stop",
        async () => !(await arco("ls")).sessions.some((s: any) => s.agent === "grok" && s.pid),
      )
    }
    // With a hook of the user's, grok asks for folder trust nearly everywhere: once the last session
    // arco runs is gone, so are arco's entries, and the user's config is as it was.
    expect(existsSync(hooksFile)).toBe(true)
    await stopAll()
    await until("arco's grok entries to go", async () => !existsSync(hooksFile))
    expect(readFileSync(path.join(grokDir, "config.toml"), "utf8")).toBe(GROK_CONFIG)

    // A new session adds them again for as long as it runs.
    const s = (await arco("new", "--agent", "grok", "--title", "again", "look around")).session
    await idle(s.id)
    expect(existsSync(hooksFile)).toBe(true)
    await stopAll()
    await until("arco's grok entries to go", async () => !existsSync(hooksFile))

    // Another arco's entries (an installed one, while this is a checkout) aren't this one's to take
    // out: its sessions may be using them. Not as a daemon starts, nor as it stops.
    const theirs =
      JSON.stringify(
        {
          hooks: {
            Stop: [
              { hooks: [{ type: "command", command: "/elsewhere/arco", args: ["hook", "grok", "Stop"], timeout: 10 }] },
            ],
          },
        },
        null,
        2,
      ) + "\n"
    mkdirSync(path.dirname(hooksFile), { recursive: true })
    writeFileSync(hooksFile, theirs)
    await run(["daemon", "stop"])
    await arco("ls")
    await Bun.sleep(300)
    expect(readFileSync(hooksFile, "utf8")).toBe(theirs)
    rmSync(hooksFile)

    // Installed on purpose, they stay.
    await arco("hooks", "install", "--agent", "grok")
    const kept = (await arco("new", "--agent", "grok", "--title", "kept", "look around")).session
    await idle(kept.id)
    await stopAll()
    await Bun.sleep(500)
    expect(existsSync(hooksFile)).toBe(true)
  },
  90000,
)

test.skipIf(!canRun)(
  "arco hooks uninstall --agent takes arco's entries out and leaves the user's files as they were",
  async () => {
    const agy = await arco("hooks", "uninstall", "--agent", "antigravity")
    expect(agy.files.every((f: any) => f.state === "missing")).toBe(true)
    expect(json(gemini, "hooks.json")).toEqual({ mine: MINE })
    expect(json(gemini, "mcp_config.json")).toEqual({ mcpServers: { theirs: THEIRS } })

    const grok = await arco("hooks", "uninstall", "--agent", "grok")
    expect(grok.files.every((f: any) => f.state === "missing")).toBe(true)
    expect(existsSync(path.join(grokDir, "hooks", "arco.json"))).toBe(false)
    expect(readFileSync(path.join(grokDir, "config.toml"), "utf8")).toBe(GROK_CONFIG)

    const status = await arco("hooks", "status", "--agent", "grok")
    expect(status.files.map((f: any) => f.state)).toEqual(["missing", "missing"])
    const bad = await run(["hooks", "status", "--agent", "opencode", "--json"])
    expect(bad.code).toBe(2)
    expect(JSON.parse(bad.err.trim().split("\n").pop()!).reason).toBe("invalid_arguments")
  },
)

test.skipIf(!canRun)(
  "fx runs over ACP by default, with the arco tools as an MCP server of its session and its replies as last messages",
  async () => {
    const parent = (await arco("new", "--agent", "fx", "--title", "fx parent", "hello there")).session
    expect(parent.meta.transport).toBe("acp")
    const done = await idle(parent.id)
    expect(done.meta.lastMessage).toStartWith("you said: hello there")
    const state = json(acpHome, `fake-acp-${done.agentSessionId}.json`)
    const arcoServer = state.mcpServers.find((m: any) => m.name === "arco")
    expect(arcoServer.args.at(-1)).toBe("mcp")
    expect(arcoServer.env).toContainEqual({ name: "ARCO_SESSION_ID", value: parent.id })

    // A research sub-agent over ACP: its edits are refused, and its reply is its answer.
    const child = (await arco("spawn", "--parent", parent.id, "--agent", "fx", "ask before writing, then write z.txt"))
      .sessions[0]
    const w = await arco("wait", "--parent", parent.id, child.id, "--timeout", "60")
    const report = w.agents.find((r: any) => r.id === child.id)
    expect(report.message).toEqual({ text: "not allowed to write z.txt", source: "hook" })
    expect(existsSync(path.join(done.worktreePath, "z.txt"))).toBe(false)
  },
  60000,
)
