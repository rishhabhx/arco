/**
 * Accounts end to end, with a stand-in Claude Code (fake-claude.cjs) that keeps a login and a
 * conversation record in whichever config folder it runs with: accounts are added and signed in,
 * `account ls` says who each is signed in as (from the agent's own status command), a running
 * conversation moves to another account and goes on there (its record carried into that account's
 * folder, the carried bytes remembered in carried.jsonl so Activity counts them once), model and
 * effort switch the same way, a profile's account applies to new agents, and what can't switch
 * says what can.
 */
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test"
import path from "node:path"
import os from "node:os"
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { removeWhenFree } from "../../core/test/support/cleanup.ts"
import { envWithBin } from "./env.ts"

const MAIN = path.resolve(import.meta.dir, "../src/main.ts")
const tmp = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "arco-accounts-")))
const proj = path.join(tmp, "proj")
const fakeBin = path.join(tmp, "bin")
const home = path.join(tmp, "home")
const claudeDir = path.join(tmp, "claude")
const win = process.platform === "win32"
const canRun = Boolean(Bun.which("node")) && (!win || Boolean(Bun.which("bash")))

const env = {
  ...envWithBin(fakeBin),
  ARCO_HOME: home,
  // Skills of the machine's own stay out of it (Claude launches link them).
  ARCO_AGENTS_DIR: path.join(home, "agents"),
  ARCO_GEMINI_HOME: path.join(tmp, "gemini"),
  ARCO_SOCKET: win ? `\\\\.\\pipe\\arco-accounts-${process.pid}` : path.join(tmp, "s.sock"),
  ARCO_SELF: JSON.stringify([process.execPath, MAIN]),
  ARCO_WATCH: "0",
  CLAUDE_CONFIG_DIR: claudeDir,
  CODEX_HOME: path.join(tmp, "codex"),
  FAKE_CLAUDE_STRICT_RESUME: "1",
}

async function run(...args: string[]) {
  const p = Bun.spawn([process.execPath, MAIN, ...args, "--json"], {
    env,
    cwd: proj,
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
  if (r.code !== 0) throw new Error(`arco ${args.join(" ")} exited ${r.code}: ${JSON.stringify(r.err)}`)
  return r.out
}
async function waitFor<T>(what: string, fn: () => Promise<T | undefined | null | false>, ms = 20000): Promise<T> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const v = await fn()
    if (v) return v
    await Bun.sleep(250)
  }
  throw new Error(`timed out waiting for ${what}`)
}
const session = async (id: string) => (await arco("ls")).sessions.find((s: any) => s.id === id)
const status = (id: string, want: string) =>
  waitFor(`${id} ${want}`, async () => ((await session(id))?.status === want ? session(id) : null))
const carried = () =>
  readFileSync(path.join(home, "carried.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l))
const account = async (id: string) => (await arco("account", "ls")).accounts.find((a: any) => a.id === id)
/** The conversation's record under a config folder, found by id as the agent finds it. */
function recordIn(dir: string, id: string) {
  const projects = path.join(dir, "projects")
  if (!existsSync(projects)) return null
  for (const d of readdirSync(projects))
    if (existsSync(path.join(projects, d, `${id}.jsonl`))) return path.join(projects, d, `${id}.jsonl`)
  return null
}

beforeAll(() => {
  mkdirSync(proj, { recursive: true })
  mkdirSync(fakeBin, { recursive: true })
  copyFileSync(path.join(import.meta.dir, "fakes", "fake-claude.cjs"), path.join(fakeBin, "fake-claude.cjs"))
  if (win) writeFileSync(path.join(fakeBin, "claude.cmd"), `@ECHO off\r\nnode "%dp0%\\fake-claude.cjs" %*\r\n`)
  else {
    writeFileSync(
      path.join(fakeBin, "claude"),
      `#!/bin/sh\nexec node "${path.join(fakeBin, "fake-claude.cjs")}" "$@"\n`,
    )
    chmodSync(path.join(fakeBin, "claude"), 0o755)
  }
})

afterAll(async () => {
  await run("daemon", "stop")
  await Bun.sleep(500)
  await removeWhenFree(tmp)
}, 30000)

// Each test waits on a daemon, the stand-in agent and its hooks.
setDefaultTimeout(60_000)

let work: any

test.skipIf(!canRun)("an account is added, signed in, and named by the agent's own status", async () => {
  work = (await arco("account", "add", "claude", "work")).account
  expect(work.id).toBe("claude:work")
  expect(existsSync(work.profileDir)).toBe(true)

  // Nobody is signed in yet, and the agent says so.
  const before = await account("claude:work")
  expect(before.status).toMatchObject({ signedIn: false, email: null, source: "claude auth status" })
  expect((await account("claude:default")).status.signedIn).toBe(false)

  // Signing in runs the agent's own login in a session. While it waits for the code it isn't an
  // agent at work, asking again opens the same sign-in, and nothing signs the account out meanwhile.
  const { session: login } = await arco("account", "login", "claude:work")
  expect(login.kind).toBe("login")
  expect(await account("claude:work")).toMatchObject({ running: 0, signingIn: login.id })
  expect((await arco("account", "login", "claude:work")).session.id).toBe(login.id)
  const early = await run("account", "logout", "claude:work")
  expect(early.code).toBe(1)
  expect(early.err).toMatchObject({ reason: "busy", next: `arco stop ${login.id}` })

  // Its end makes arco ask again.
  await arco("send", login.id, "the-code")
  const after = await waitFor("work signed in", async () => {
    const a = await account("claude:work")
    return a.status.signedIn ? a : null
  })
  expect(after.status).toMatchObject({
    signedIn: true,
    method: "Claude subscription",
    email: "work@example.com",
    plan: "max",
  })
  expect(existsSync(path.join(work.profileDir, "fake-login.json"))).toBe(true)

  // A sign-in arco didn't see is picked up when asked again.
  mkdirSync(claudeDir, { recursive: true })
  writeFileSync(path.join(claudeDir, "fake-login.json"), JSON.stringify({ email: "me@example.com" }))
  expect((await account("claude:default")).status.signedIn).toBe(false)
  const fresh = (await arco("account", "ls", "--refresh")).accounts.find((a: any) => a.id === "claude:default")
  expect(fresh.status).toMatchObject({ signedIn: true, email: "me@example.com" })

  // A signed-in account isn't signed in again by accident: that replaces a login in use.
  const again = await run("account", "login", "claude:work")
  expect(again.code).toBe(1)
  expect(again.err).toMatchObject({ reason: "already_signed_in", next: "arco account login claude:work --force" })
  expect((await account("claude:work")).signingIn).toBeNull()
})

let s: any

test.skipIf(!canRun)("a conversation moves to another account and goes on there", async () => {
  s = (await arco("new", "write one.txt", "--agent", "claude", "--no-worktree", "--title", "moves")).session
  expect(s.accountId).toBe("claude:default")
  await status(s.id, "waiting")
  expect(existsSync(path.join(proj, "one.txt"))).toBe(true)
  const native = (await session(s.id)).agentSessionId as string
  const original = recordIn(claudeDir, native)!
  expect(original).not.toBeNull()
  expect(recordIn(work.profileDir, native)).toBeNull()

  const switched = (await arco("switch", s.id, "--account", "claude:work")).session
  expect(switched.id).toBe(s.id)
  expect(switched.accountId).toBe("claude:work")

  // The record went along, every line of it, to the same place under the other account.
  const copy = recordIn(work.profileDir, native)!
  expect(path.relative(work.profileDir, copy)).toBe(path.relative(claudeDir, original))
  expect(readFileSync(copy, "utf8")).toBe(readFileSync(original, "utf8"))
  expect(carried()).toEqual([
    expect.objectContaining({
      file: copy,
      from: 0,
      to: statSync(original).size,
      sessionId: s.id,
      fromAccount: "claude:default",
      toAccount: "claude:work",
    }),
  ])

  // The agent resumed the conversation with the other account's folder (a missing record fails
  // the stand-in's resume), and the next turn lands in the copy, not the original.
  await status(s.id, "waiting")
  await arco("send", s.id, "write two.txt")
  await waitFor("two.txt", async () => existsSync(path.join(proj, "two.txt")))
  await status(s.id, "waiting")
  expect(readFileSync(copy, "utf8")).toContain("write two.txt")
  expect(readFileSync(original, "utf8")).not.toContain("write two.txt")
  const after = await session(s.id)
  expect(after.meta.switches).toEqual([
    expect.objectContaining({ from: "claude:default", to: "claude:work", model: null }),
  ])
  // The switch noted the conversation's totals so far: what the first account took (one turn).
  expect(after.meta.switches[0].usage.tokens).toMatchObject({ input: 10, output: 5 })
  expect((await account("claude:work")).running).toBe(1)
})

test.skipIf(!canRun)("what can't switch says what can", async () => {
  const none = await run("switch", s.id)
  expect(none.code).toBe(2)
  expect(none.err.reason).toBe("missing_argument")

  const same = await run("switch", s.id, "--account", "claude:work")
  expect(same.code).toBe(2)
  expect(same.err.reason).toBe("invalid_arguments")

  // Another agent can't take over the conversation: a hand-off can.
  const other = await run("switch", s.id, "--account", "codex:default")
  expect(other.code).toBe(2)
  expect(other.err.next).toBe(`arco handoff ${s.id} --agent codex --account codex:default`)

  const missing = await run("switch", s.id, "--account", "claude:nobody")
  expect(missing.code).not.toBe(0)
})

test.skipIf(!canRun)("mid-turn, a switch waits to be forced; the model changes the same way", async () => {
  await arco("send", s.id, "take your time, then write three.txt")
  await status(s.id, "working")
  const busy = await run("switch", s.id, "--model", "claude-haiku-5-5")
  expect(busy.code).toBe(1)
  expect(busy.err.reason).toBe("busy")
  expect(busy.err.next).toBe(`arco switch ${s.id} --model claude-haiku-5-5 --force`)

  const forced = (await arco("switch", s.id, "--model", "claude-haiku-5-5", "--force")).session
  expect(forced.accountId).toBe("claude:work")
  expect(forced.meta.model).toBe("claude-haiku-5-5")
  await status(s.id, "waiting")
  // Same account: nothing was carried again.
  expect(carried()).toHaveLength(1)

  // And back to the first account: the turns taken on work go along too.
  const back = (await arco("switch", s.id, "--account", "default", "--model", "default")).session
  expect(back.accountId).toBe("claude:default")
  expect(back.meta.model).toBeUndefined()
  const native = back.agentSessionId as string
  expect(readFileSync(recordIn(claudeDir, native)!, "utf8")).toContain("write two.txt")
  expect(carried()).toHaveLength(2)
  await status(s.id, "waiting")

  // Usage per account splits the conversation at each move: default took the first turn, work the
  // next two (the second a model change, not a move). Records aren't watched in this test, so
  // default's turns since coming back are unknown and its row is a lower bound.
  const switches = (await session(s.id)).meta.switches
  expect(switches.map((w: any) => [w.from, w.to, w.usage?.tokens?.input ?? null])).toEqual([
    ["claude:default", "claude:work", 10],
    ["claude:work", "claude:work", null],
    ["claude:work", "claude:default", 30],
  ])
  const { accounts } = await arco("usage")
  const row = (k: string) => accounts.find((r: any) => r.key === k)
  expect([row("claude:work").tokens.input, row("claude:work").withTokens, row("claude:work").sessions]).toEqual([
    20, 1, 1,
  ])
  expect([row("claude:default").tokens.input, row("claude:default").withTokens]).toEqual([10, 0])
})

test.skipIf(!canRun)("a profile's account applies to new agents unless one is named", async () => {
  const { settings } = await arco("settings", "set", "ui", "--agent", "claude", "--account", "claude:work")
  expect(settings.profiles.ui).toMatchObject({ agent: "claude", account: "work" })

  const fromProfile = (await arco("new", "--type", "ui", "--no-worktree", "--title", "ui work")).session
  expect(fromProfile.accountId).toBe("claude:work")
  const named = (
    await arco("new", "--type", "ui", "--account", "claude:default", "--no-worktree", "--title", "ui mine")
  ).session
  expect(named.accountId).toBe("claude:default")

  const wrong = await run("settings", "set", "ui", "--account", "codex:default")
  expect(wrong.code).toBe(2)
  // Another agent clears the account, which belonged to the old one.
  const { settings: cleared } = await arco("settings", "set", "ui", "--agent", "shell")
  expect(cleared.profiles.ui.account).toBeNull()
  await arco("stop", fromProfile.id)
  await arco("stop", named.id)
})

test.skipIf(!canRun)(
  "a new profile's first-run setup shows as waiting on you, and the task goes on after it",
  async () => {
    const fresh = (await arco("account", "add", "claude", "fresh")).account
    writeFileSync(path.join(fresh.profileDir, "fake-first-run"), "")
    const s = (
      await arco("new", "--agent", "claude", "--account", "claude:fresh", "--title", "fresh", "write fresh.txt")
    ).session
    const blocked = await waitFor("the first-run setup", async () => {
      const x = await session(s.id)
      return x?.meta.blocker === "first-run setup" ? x : null
    })
    expect(blocked).toMatchObject({ status: "waiting", attention: "input" })
    // The theme, then the security notes: Enter on each.
    await arco("send", s.id, "--keys", "\\r")
    await Bun.sleep(1200)
    await arco("send", s.id, "--keys", "\\r")
    const done = await waitFor("the task after the setup", async () => {
      const x = await session(s.id)
      return x?.meta.turnEndedAt ? x : null
    })
    expect(done.meta.blocker ?? null).toBeNull()
    expect(existsSync(path.join(done.worktreePath, "fresh.txt"))).toBe(true)
    await arco("stop", s.id)
  },
)

test.skipIf(!canRun)("signing out asks the agent to, and says so after", async () => {
  const { status } = await arco("account", "logout", "claude:work")
  expect(status).toMatchObject({ signedIn: false, email: null })
  expect(existsSync(path.join(work.profileDir, "fake-login.json"))).toBe(false)
  expect((await account("claude:work")).status.signedIn).toBe(false)
  // The other accounts keep their logins.
  expect((await account("claude:default")).status.signedIn).toBe(true)
  const none = await run("account", "logout", "antigravity:default")
  expect(none.err?.reason).toBe("unsupported")
})
