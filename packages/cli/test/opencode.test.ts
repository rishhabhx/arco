/**
 * OpenCode sessions arco runs, with a stand-in (fake-opencode.cjs) that keeps its session in an
 * OpenCode-style database. OpenCode has no hooks, so when a turn ends comes from that database: a
 * turn recorded after the screen has already gone quiet still counts (a sub-agent finishes, with its
 * report), and a turn that ends on the plan's usage limit makes the agent "limited" from the records
 * alone, until a later turn goes through.
 */
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test"
import path from "node:path"
import os from "node:os"
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync, chmodSync } from "node:fs"
import { removeWhenFree } from "../../core/test/support/cleanup.ts"
import { envWithBin } from "./env.ts"

const MAIN = path.resolve(import.meta.dir, "../src/main.ts")
const tmp = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "arco-opencode-")))
const repo = path.join(tmp, "proj")
const fakeBin = path.join(tmp, "bin")
const home = path.join(tmp, "home")
const win = process.platform === "win32"
const canRun = Boolean(Bun.which("node"))

const env: Record<string, string> = {
  ...envWithBin(fakeBin),
  ARCO_HOME: home,
  // Skills of the machine's own stay out of it (Claude launches link them).
  ARCO_AGENTS_DIR: path.join(home, "agents"),
  ARCO_GEMINI_HOME: path.join(tmp, "gemini"),
  ARCO_SOCKET: win ? `\\\\.\\pipe\\arco-opencode-${process.pid}` : path.join(tmp, "s.sock"),
  ARCO_SELF: JSON.stringify([process.execPath, MAIN]),
  // Records are read for arco's own sessions only.
  ARCO_WATCH: "managed",
  CLAUDE_CONFIG_DIR: path.join(tmp, "claude"),
  CODEX_HOME: path.join(tmp, "codex"),
  XDG_DATA_HOME: path.join(tmp, "xdg"),
}
delete env.ARCO_SESSION_ID

async function run(...args: string[]) {
  const p = Bun.spawn([process.execPath, MAIN, ...args, "--json"], {
    env,
    cwd: repo,
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  })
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
const session = async (id: string) => (await arco("ls")).sessions.find((s: any) => s.id === id)
async function until<T>(what: string, fn: () => Promise<T | null | undefined | false>, ms = 30000): Promise<T> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const v = await fn()
    if (v) return v
    await Bun.sleep(300)
  }
  throw new Error(`timed out waiting for ${what}`)
}

beforeAll(() => {
  mkdirSync(repo, { recursive: true })
  mkdirSync(fakeBin, { recursive: true })
  const git = (...a: string[]) => Bun.spawnSync(["git", ...a], { cwd: repo, stdout: "pipe", stderr: "pipe" })
  git("init", "-q", "-b", "main")
  writeFileSync(path.join(repo, "a.txt"), "a\n")
  git("add", "-A")
  git("-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-qm", "init")
  copyFileSync(path.join(import.meta.dir, "fakes", "fake-opencode.cjs"), path.join(fakeBin, "fake-opencode.cjs"))
  if (win) writeFileSync(path.join(fakeBin, "opencode.cmd"), `@ECHO off\r\nnode "%dp0%\\fake-opencode.cjs" %*\r\n`)
  else {
    writeFileSync(
      path.join(fakeBin, "opencode"),
      `#!/bin/sh\nexec node "${path.join(fakeBin, "fake-opencode.cjs")}" "$@"\n`,
    )
    chmodSync(path.join(fakeBin, "opencode"), 0o755)
  }
})

afterAll(async () => {
  await run("daemon", "stop")
  await Bun.sleep(500)
  await removeWhenFree(tmp)
}, 30000)

// Each test waits on a daemon, the stand-in's turns and the records being read.
setDefaultTimeout(90_000)

let parent: any

test.skipIf(!canRun)(
  "a turn OpenCode records after its screen went quiet still finishes a sub-agent, with its report",
  async () => {
    parent = (await arco("new", "look around", "--agent", "opencode", "--no-worktree", "--title", "lead")).session
    const child = (await arco("spawn", "--parent", parent.id, "--agent", "opencode", "--build", "write b.txt"))
      .sessions[0]
    // Before the turn is recorded the screen has been quiet for seconds: that alone isn't the end.
    await until("the screen to go quiet", async () => (await session(child.id))?.status === "waiting")
    expect((await arco("result", child.id)).state).toBe("running")

    const w = await arco("wait", "--parent", parent.id, child.id, "--timeout", "60")
    expect(w.timedOut).toBe(false)
    const r = w.agents[0]
    expect(r.state).toBe("finished")
    expect(r.message?.text).toBe("Report: wrote b.txt")
    expect(existsSync(path.join(r.worktreePath, "b.txt"))).toBe(true)
    const s = await session(child.id)
    expect([s.meta.statusSource, s.meta.blocker ?? null]).toEqual(["records", null])
  },
)

test.skipIf(!canRun)(
  "a turn that ends on the plan's usage limit makes it limited, from the records alone, until a turn goes through",
  async () => {
    const child = (await arco("spawn", "--parent", parent.id, "--agent", "opencode", "look around [limit]")).sessions[0]
    const w = await arco("wait", "--parent", parent.id, child.id, "--timeout", "60")
    expect(w.agents[0].state).toBe("limited")
    const s = await session(child.id)
    expect(s.meta).toMatchObject({ blocker: "usage limit", blockerFrom: "records" })
    expect(s.meta.lastError).toContain("Free usage limit reached")
    expect(s.attention).toBe("input")
    // The screen never showed it; looking at the screen again doesn't clear it.
    await Bun.sleep(3500)
    expect((await session(child.id)).meta.blocker).toBe("usage limit")

    // Asked again (after a switch to another model, say), it is working on it until the records say
    // how that turn went: here it goes through, and it is no longer limited.
    const { ArcoClient } = await import("@arco/core")
    Object.assign(process.env, { ARCO_HOME: home, ARCO_SOCKET: env.ARCO_SOCKET })
    const c = await ArcoClient.connect({ autostart: false })
    try {
      expect(
        (await c.request("subagent.message", { parentId: parent.id, id: child.id, text: "look again" })).state,
      ).toBe("running")
    } finally {
      c.close()
    }
    const again = await arco("wait", "--parent", parent.id, child.id, "--timeout", "60")
    expect(again.agents[0].state).toBe("finished")
    expect(again.agents[0].message?.text).toBe("Report: looked around, changed nothing")
    const after = await session(child.id)
    expect([after.meta.blocker, after.meta.blockerFrom, after.attention]).toEqual([null, null, null])
  },
)

test.skipIf(!canRun)("a turn its records say failed on another error reads as failed, with the error", async () => {
  const child = (await arco("spawn", "--parent", parent.id, "--agent", "opencode", "look around [autherror]"))
    .sessions[0]
  const w = await arco("wait", "--parent", parent.id, child.id, "--timeout", "60")
  expect(w.agents[0]).toMatchObject({ state: "failed", error: "Invalid API key for provider opencode" })
  const s = await session(child.id)
  expect(s.meta.turnFailed).toMatchObject({ error: "provider.auth", retryAt: null })
  expect([s.attention, s.meta.blocker ?? null]).toEqual(["error", null])
})
