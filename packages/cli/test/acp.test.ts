/**
 * ACP sessions end to end: arco runs a stand-in ACP agent (fake-acp-agent.cjs) through
 * `arco acp-bridge` in a real PTY. Status comes from protocol turns, permission requests are
 * answered from arco, and stop + resume reloads the conversation.
 */
import { afterAll, beforeAll, expect, test } from "bun:test"
import path from "node:path"
import os from "node:os"
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { removeWhenFree } from "../../core/test/support/cleanup.ts"

const MAIN = path.resolve(import.meta.dir, "../src/main.ts")
const FAKE = path.resolve(import.meta.dir, "fakes", "fake-acp-agent.cjs")
const tmp = mkdtempSync(path.join(os.tmpdir(), "arco-acp-"))
const repo = path.join(tmp, "proj")
const home = path.join(tmp, "home")
const win = process.platform === "win32"
const canRun = Boolean(Bun.which("node"))
const env = {
  ...process.env,
  ARCO_HOME: home,
  // Skills of the machine's own stay out of it (Claude launches link them).
  ARCO_AGENTS_DIR: path.join(home, "agents"),
  ARCO_GEMINI_HOME: path.join(tmp, "gemini"),
  ARCO_SOCKET: win ? `\\\\.\\pipe\\arco-acp-${process.pid}` : path.join(tmp, "s.sock"),
  ARCO_SELF: JSON.stringify([process.execPath, MAIN]),
  ARCO_WATCH: "0",
  FAKE_ACP_HOME: tmp,
  XDG_DATA_HOME: path.join(tmp, "xdg"),
}
delete (env as any).ARCO_SESSION_ID

async function arco(...args: string[]) {
  const p = Bun.spawn([process.execPath, MAIN, ...args, "--json"], { env, cwd: repo, stdout: "pipe", stderr: "pipe" })
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  if (code !== 0) throw new Error(`arco ${args.join(" ")} exited ${code}: ${err}`)
  return out.trim() ? JSON.parse(out) : null
}
async function client() {
  const { ArcoClient } = await import("@arco/core")
  Object.assign(process.env, { ARCO_HOME: home, ARCO_SOCKET: env.ARCO_SOCKET })
  return ArcoClient.connect({ autostart: false })
}
async function until<T>(what: string, fn: () => Promise<T | false | undefined>, ms = 30000): Promise<T> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const v = await fn()
    if (v) return v
    await Bun.sleep(200)
  }
  throw new Error(`timed out waiting for ${what}`)
}

beforeAll(() => {
  mkdirSync(repo, { recursive: true })
  const git = (...a: string[]) => Bun.spawnSync(["git", ...a], { cwd: repo })
  git("init", "-q", "-b", "main")
  writeFileSync(path.join(repo, "a.txt"), "a\n")
  git("add", "-A")
  git("-c", "user.email=t@e", "-c", "user.name=t", "commit", "-qm", "init")
  mkdirSync(home, { recursive: true })
  // TOML literal strings keep Windows backslashes as they are.
  writeFileSync(
    path.join(home, "config.toml"),
    `[acp.commands]\nopencode = ['node', '${FAKE}']\ncodex = ['node', '${FAKE}']\n`,
  )
})

afterAll(async () => {
  try {
    await arco("daemon", "stop")
  } catch {}
  await Bun.sleep(500)
  await removeWhenFree(tmp)
}, 30000)

test.skipIf(!canRun)(
  "an ACP session works, asks for permission through arco, and resumes its conversation",
  async () => {
    const { session } = await arco("new", "write hello.txt", "--agent", "opencode", "--acp", "--model", "big")
    expect(session.meta).toMatchObject({ transport: "acp", statusSource: "hooks", approve: "ask" })
    const c = await client()
    const get = async () => (await c.request("session.get", { id: session.id })) as any
    const screen = async () => ((await c.request("session.screen", { id: session.id })) as any).text as string

    // First turn: exact status from the protocol, the agent's own session id, the file it wrote.
    let s = await until("first turn", async () => {
      const x = await get()
      return (
        x.status === "waiting" && x.agentSessionId?.startsWith("fake_") && (await screen()).includes("turn ended") && x
      )
    })
    expect(existsSync(path.join(s.worktreePath, "hello.txt"))).toBe(true)
    const lines = (await screen()).split("\n").map((l) => l.trimEnd())
    // Thinking, tool calls and replies each start their own line.
    expect(lines).toContain("I will write the file.")
    expect(lines.some((l) => l.includes("▸ Write hello.txt"))).toBe(true)
    expect(lines).toContain("wrote hello.txt")
    expect(await screen()).toContain("model big")

    // A permission request shows up as attention, and is answered by typing its number.
    await c.request("session.send", { id: session.id, text: "this one needs permission" })
    await until("permission prompt", async () => (await get()).attention === "permission")
    expect(await screen()).toContain("1. Allow once")
    await c.request("session.send", { id: session.id, text: "1" })
    await until(
      "permission granted",
      async () => (await get()).status === "waiting" && (await screen()).includes("permission granted"),
    )

    // Stop, resume: the conversation is loaded back and continues.
    await c.request("session.stop", { id: session.id })
    await until("stopped", async () => (await get()).status === "stopped")
    await c.request("session.resume", { id: session.id })
    await until("history replayed", async () => (await screen()).includes("earlier conversation loaded"))
    const replay = (await screen()).split("\n").map((l) => l.trimEnd())
    expect(replay).toContain("› write hello.txt")
    expect(replay).toContain("› this one needs permission")
    await c.request("session.send", { id: session.id, text: "hello again" })
    await until("follow-up after resume", async () => (await screen()).includes("3 prompts so far"))
    s = await get()
    expect(s.status).toBe("waiting")
    const after = (await screen()).split("\n").map((l) => l.trimEnd())
    expect(after).toContain("Thinking it over.")
    expect(after.some((l) => l.startsWith("you said: hello again"))).toBe(true)
    expect(after).toContain("─ turn ended ─")

    const events = ((await c.request("session.events", { id: session.id })) as any[]).map((e) => e.type)
    expect(events).toEqual(
      expect.arrayContaining([
        "hook:acp:SessionStart",
        "hook:acp:UserPromptSubmit",
        "hook:acp:Stop",
        "hook:acp:Notification",
      ]),
    )
    c.close()
  },
  90000,
)

test("a hand-off prompt carries the task, the changes and the end of the screen, without terminal chrome", async () => {
  const { handoffPrompt, screenTail } = await import("../../core/src/handoff.ts")
  const screen = ["╭──────╮", "│      │", "  working on it", "", "━━━━━━━━", "  Hit the usage limit  ", "   "].join(
    "\n",
  )
  expect(screenTail(screen)).toBe("  working on it\n  Hit the usage limit")
  expect(screenTail(Array.from({ length: 100 }, (_, i) => `line ${i}`).join("\n"), 3)).toBe("line 97\nline 98\nline 99")
  const p = handoffPrompt({
    fromLabel: "Codex",
    task: "add a cache",
    reason: "it hit its usage limit",
    base: "0123456789abcdef",
    changes: ["M src/a.ts"],
    screen,
    note: "tests first",
  })
  expect(p).toContain("another agent (Codex) was working on in this worktree; it hit its usage limit.")
  expect(p).toContain("The task:\nadd a cache")
  expect(p).toContain("compared with 0123456789ab:\nM src/a.ts")
  expect(p).toContain("git diff 0123456789ab")
  expect(p).toContain("Hit the usage limit")
  expect(p).toContain("A note from the person handing it over: tests first")
  expect(
    handoffPrompt({ fromLabel: "Codex", task: "t", reason: null, base: "abc", changes: [], screen: "", note: null }),
  ).toContain("hasn't changed any files yet")
})

test.skipIf(!canRun)(
  "hand-off continues a task with another agent in the same worktree",
  async () => {
    const { session: a } = await arco("new", "write hello.txt", "--agent", "opencode", "--acp", "--title", "greeting")
    const c = await client()
    const get = async (id: string) => (await c.request("session.get", { id })) as any
    const screen = async (id: string) => ((await c.request("session.screen", { id })) as any).text as string
    await until(
      "first agent's turn",
      async () => (await get(a.id)).status === "waiting" && (await screen(a.id)).includes("turn ended"),
    )

    const { session: b } = await arco("handoff", a.id, "--agent", "codex", "--acp", "--message", "keep it short")
    expect(b).toMatchObject({
      agent: "codex",
      worktreePath: a.worktreePath,
      branch: a.branch,
      parentId: a.id,
      title: "greeting",
    })
    expect(b.meta).toMatchObject({ ownsWorktree: true, handoffFrom: a.id, task: "write hello.txt", transport: "acp" })
    expect(b.prompt).toContain("another agent (OpenCode)")
    expect(b.prompt).toContain("The task:\nwrite hello.txt")
    expect(b.prompt).toMatch(/A\s+hello\.txt/)
    expect(b.prompt).toContain("keep it short")
    const old = await get(a.id)
    expect(old.status).toBe("stopped")
    expect(old.meta).toMatchObject({ ownsWorktree: false, handedOffTo: b.id })
    await until(
      "second agent's turn",
      async () => (await get(b.id)).status === "waiting" && (await screen(b.id)).includes("turn ended"),
    )

    // A chain keeps the original task instead of nesting hand-off prompts.
    const { session: d } = await arco("handoff", b.id, "--agent", "opencode", "--acp")
    expect(d.meta.task).toBe("write hello.txt")
    expect(d.prompt.split("\n\n")[1]).toBe("The task:\nwrite hello.txt")
    expect(d.prompt).toContain("another agent (Codex)")

    // Each session is handed off once; the worktree survives removing the earlier ones.
    const again = Bun.spawn([process.execPath, MAIN, "handoff", a.id, "--agent", "codex", "--json"], {
      env,
      cwd: repo,
      stdout: "pipe",
      stderr: "pipe",
    })
    expect(await again.exited).toBe(1)
    expect(await new Response(again.stderr).text()).toContain("already handed off")
    await arco("rm", a.id)
    await arco("rm", b.id)
    expect(existsSync(path.join(a.worktreePath, "hello.txt"))).toBe(true)
    await arco("stop", d.id)
    await until("last agent stopped", async () => (await get(d.id)).status === "stopped")
    await arco("rm", d.id)
    await until("worktree removed with its last owner", async () => !existsSync(a.worktreePath))
    c.close()
  },
  90000,
)

test.skipIf(!canRun)(
  "approve = auto answers permission requests itself",
  async () => {
    const { session } = await arco("new", "this needs permission", "--agent", "opencode", "--acp", "--approve", "auto")
    const c = await client()
    await until("auto-approved turn", async () => {
      const t = ((await c.request("session.screen", { id: session.id })) as any).text as string
      return t.includes("approved automatically") && t.includes("permission granted")
    })
    const s: any = await c.request("session.get", { id: session.id })
    expect(s.attention).toBe(null)
    c.close()
  },
  60000,
)
