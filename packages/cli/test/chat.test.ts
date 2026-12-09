/**
 * arco's own chat, end to end through the daemon, with stand-ins for Claude Code (stream-json) and Codex
 * (app-server): a chat session runs its agent without a terminal, its turns' items reach clients as events and are
 * kept on disk, an approval the agent asks for is answered in the chat, and the conversation moves to another agent
 * (given the conversation so far), another model (the same conversation, the model set for the turn), and back (its
 * own conversation, given only what it missed). a stopped chat's agent starts again with its own conversation on the
 * next message; one whose conversation is gone is given the whole chat. the agent reads what it wasn't given with
 * read_conversation (chat.read).
 */
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test"
import path from "node:path"
import os from "node:os"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { removeWhenFree } from "../../core/test/support/cleanup.ts"
import { catchUpPrompt, readConversation, takeoverPrompt } from "../../core/src/chat/context.ts"
import { cli, installFake, isolatedEnv } from "./harness.ts"

const tmp = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "arco-chat-")))
const proj = path.join(tmp, "proj")
const fakeBin = path.join(tmp, "bin")
const claudeLog = path.join(tmp, "claude.log")
const codexLog = path.join(tmp, "codex.log")
const lostFile = path.join(tmp, "lost-conversations.txt")
const fakeAcp = path.resolve(import.meta.dir, "fakes", "fake-acp-agent.cjs")
const canRun = Boolean(Bun.which("node"))
const env = isolatedEnv(tmp, "chat", {
  bin: fakeBin,
  extra: { FAKE_CLAUDE_LOG: claudeLog, FAKE_CODEX_LOG: codexLog, FAKE_CLAUDE_LOST: lostFile, FAKE_ACP_HOME: tmp },
})
const { run, arco } = cli(env, () => proj)

let c: any
const events: any[] = []
async function client() {
  const { ArcoClient } = await import("@arco/core")
  Object.assign(process.env, { ARCO_HOME: env.ARCO_HOME, ARCO_SOCKET: env.ARCO_SOCKET })
  return ArcoClient.connect({ autostart: false })
}
async function until<T>(what: string, fn: () => Promise<T | null | undefined | false>, ms = 20000): Promise<T> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const v = await fn()
    if (v) return v
    await Bun.sleep(150)
  }
  throw new Error(`timed out waiting for ${what}`)
}
const items = async (id: string) => (await c.request("chat.items", { id })).items as any[]
const turns = async (id: string) => (await items(id)).filter((i) => i.kind === "turn")
/** the chat after its n-th turn has ended. */
const afterTurn = (id: string, n: number) =>
  until(`turn ${n}`, async () => ((await turns(id)).length >= n ? items(id) : null))
const lines = (file: string) =>
  existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : []

beforeAll(async () => {
  mkdirSync(proj, { recursive: true })
  installFake(fakeBin, "claude", "fake-claude.cjs")
  installFake(fakeBin, "codex", "fake-codex.cjs")
  mkdirSync(path.join(tmp, "claude"), { recursive: true })
  writeFileSync(path.join(tmp, "claude", "fake-login.json"), JSON.stringify({ email: "me@example.com" }), {
    flag: "w",
  })
  // OpenCode's chat: a stand-in ACP agent, which replays a conversation it reopens.
  mkdirSync(env.ARCO_HOME!, { recursive: true })
  writeFileSync(path.join(env.ARCO_HOME!, "config.toml"), `[acp.commands]\nopencode = ['node', '${fakeAcp}']\n`)
})
afterAll(async () => {
  c?.close()
  await run("daemon", "stop")
  await Bun.sleep(500)
  await removeWhenFree(tmp)
}, 30000)
setDefaultTimeout(60_000)

test("a conversation handed to another agent keeps its first message and the latest that fit; the rest is said by number", () => {
  const at = 1
  const said = [
    { kind: "user", id: "u0", at, text: "the first thing" },
    ...Array.from({ length: 30 }, (_, i) => ({
      kind: "assistant",
      id: `a${i}`,
      at,
      text: `reply ${i} ${"x".repeat(100)}`,
      streaming: false,
      agent: "claude",
      model: null,
    })),
  ] as any[]
  const p = takeoverPrompt(said, "and now?", 1000)
  expect(p).toContain("[user] the first thing")
  expect(p).toContain("reply 29")
  expect(p).not.toContain("reply 0 ")
  expect(p).toMatch(/\[\d+ earlier messages left out \(#2 to #\d+ of this chat\): read_conversation reads them\]/)
  expect(p.trim().endsWith("and now?")).toBe(true)
})

test("an agent back in its own conversation is given only what it missed; read_conversation reads the chat", () => {
  const at = 1
  const mine = "claude|claude:default"
  const reply = (id: string, agent: string, text: string) => ({
    kind: "assistant",
    id,
    at,
    by: `${agent}|${agent}:default`,
    text,
    streaming: false,
    agent,
    model: null,
  })
  const said = [
    { kind: "user", id: "u0", at, text: "first, to claude" },
    reply("a0", "claude", "claude's answer"),
    { kind: "notice", id: "n0", at, tone: "switch", text: "now on Codex", session: null },
    { kind: "user", id: "u1", at, text: "then to codex" },
    reply("a1", "codex", "codex's answer"),
    { kind: "notice", id: "n1", at, tone: "switch", text: "now on Claude Code", session: null },
  ] as any[]
  // it saw #1 and #2 (its own turn): it's given what came after, and the new message.
  const p = catchUpPrompt(said, 2, mine, "back to you")!
  expect(p).toContain("[user] then to codex")
  expect(p).toContain("[Codex] codex's answer")
  expect(p).not.toContain("first, to claude")
  expect(p.trim().endsWith("back to you")).toBe(true)
  // what its own turns said isn't given back to it, even from before what it saw.
  expect(catchUpPrompt(said, 0, mine, "x")).not.toContain("claude's answer")
  // only arco's notes since: the message goes as it is.
  expect(catchUpPrompt(said.slice(0, 3), 2, mine, "x")).toBeNull()
  // too long: the latest that fit, and the numbers of what's left out.
  expect(catchUpPrompt(said, 2, mine, "x", 45)).toContain(
    "left out (#3 to #4 of this chat): read_conversation reads them",
  )

  expect(readConversation(said, { from: 1, to: 2 })).toContain(
    "#1 [user] first, to claude\n\n#2 [Claude Code] claude's answer",
  )
  const found = readConversation(said, { query: "CODEX'S" })
  expect(found).toContain("#5 [Codex] codex's answer")
  expect(found).not.toContain("#4")
  expect(readConversation(said, { query: "nothing like it" })).toBe('Nothing in #1 to #6 mentions "nothing like it".')
  expect(readConversation(said, {}, 30)).toContain("[there's more: read_conversation from 2]")
})

test.skipIf(!canRun)(
  "a chat on Claude Code: its turns, kept and sent as they happen, with an approval answered in it",
  async () => {
    await arco("ls") // starts the daemon
    c = await client()
    await c.request("subscribe")
    c.on("chat.item", (e: any) => events.push(e))
    c.on("chat.delta", (e: any) => events.push(e))

    const s = await c.request("chat.start", { cwd: proj, agent: "claude", title: "a chat" })
    expect(s).toMatchObject({ agent: "claude", status: "waiting", worktreePath: proj })
    expect(s.meta.transport).toBe("chat")
    expect(s.pid).toBeNull()

    await c.request("chat.send", { id: s.id, text: "hello there" })
    const first = await afterTurn(s.id, 1)
    expect(first.map((i) => i.kind)).toEqual(["user", "assistant", "turn"])
    expect(first[1]).toMatchObject({ text: "ok: hello there", agent: "claude", streaming: false })
    expect(first[2]).toMatchObject({
      end: "completed",
      agent: "claude",
      accountId: "claude:default",
      tokens: { input: 10, output: 5 },
    })
    expect((await c.request("session.get", { id: s.id })).status).toBe("waiting")
    // clients heard each item as it came.
    expect(events.some((e) => e.id === s.id && e.item?.kind === "assistant")).toBe(true)
    // the agent ran its own way: stream-json, asking arco for permissions, in the project's folder.
    const started = lines(claudeLog).find((l) => l.stream)
    expect(started.args).toEqual(
      expect.arrayContaining(["--input-format", "stream-json", "--permission-prompt-tool", "stdio"]),
    )

    // the agent asks whether a tool may run: the chat asks the user, and the session needs them meanwhile.
    await c.request("chat.send", { id: s.id, text: "ask Bash" })
    const ask = await until("an approval", async () => (await items(s.id)).find((i) => i.kind === "approval"))
    expect(ask).toMatchObject({ tool: "Bash", detail: "echo hi", status: "pending", canAlways: true })
    expect((await c.request("session.get", { id: s.id })).attention).toBe("permission")
    await c.request("chat.answer", { id: s.id, item: ask.id, allow: true })
    const second = await afterTurn(s.id, 2)
    expect(second.find((i) => i.id === ask.id).status).toBe("allowed")
    expect(second.filter((i) => i.kind === "assistant").map((i) => i.text)).toContain("Bash was allowed")
    expect(second.find((i) => i.kind === "tool")).toMatchObject({ name: "Bash", status: "done", output: "hi" })

    // what was said is kept on disk.
    expect(existsSync(path.join(env.ARCO_HOME!, "chats", `${s.id}.jsonl`))).toBe(true)
    ;(globalThis as any).chat = s.id
  },
)

test.skipIf(!canRun)(
  "the conversation moves to Codex with what was said, to another model in the same thread, and back",
  async () => {
    const id = (globalThis as any).chat as string
    const t = await c.request("chat.target", { id, agent: "codex" })
    expect(t).toMatchObject({ agent: "codex", accountId: "codex:default", model: null })
    expect((await c.request("session.get", { id })).agent).toBe("codex")
    await c.request("chat.send", { id, text: "go on please" })
    const third = await afterTurn(id, 3)
    const moved = third.find((i) => i.kind === "notice" && i.tone === "switch")
    expect(moved.text).toContain("Codex")
    // Codex was given the conversation so far, and the new message.
    const given = lines(codexLog).filter((l) => l.turn !== undefined)
    expect(given[0].turn).toContain("taking over a conversation")
    expect(given[0].turn).toContain("hello there")
    const reply = third.filter((i) => i.kind === "assistant").at(-1)
    expect(reply.agent).toBe("codex")
    expect(third.at(-1)).toMatchObject({ kind: "turn", agent: "codex", tokens: { input: 7, output: 3 } })

    // another model: the same thread, the model set for the turn.
    await c.request("chat.target", { id, model: "gpt-other", effort: "high" })
    await c.request("chat.send", { id, text: "and with the other model?" })
    await afterTurn(id, 4)
    const codex = lines(codexLog)
    expect(codex.filter((l) => l.appServer).length).toBe(1)
    expect(codex.filter((l) => l.turn !== undefined).at(-1)).toMatchObject({
      turn: "and with the other model?",
      model: "gpt-other",
      effort: "high",
    })

    // back to Claude Code: it goes on in its own conversation, given only what it missed, from the move to Codex on.
    await c.request("chat.target", { id, agent: "claude" })
    await c.request("chat.send", { id, text: "back again" })
    await afterTurn(id, 5)
    const starts = lines(claudeLog).filter((l) => l.stream)
    expect(starts.at(-1).args).toEqual(expect.arrayContaining(["--resume", starts[0].session]))
    const back = lines(claudeLog)
      .filter((l) => l.turn !== undefined)
      .at(-1)
    expect(back.turn.startsWith("While you were away")).toBe(true)
    expect(back.turn).toContain("<since-your-last-turn>\n\n[now on Codex")
    expect(back.turn).toContain("[user] go on please")
    expect(back.turn).toContain("[Codex · gpt-other] ok: and with the other model?")
    expect(back.turn.trim().endsWith("back again")).toBe(true)
  },
)

test.skipIf(!canRun)("a stopped chat's agent starts again with its own conversation on the next message", async () => {
  const id = (globalThis as any).chat as string
  const conversation = (await c.request("session.get", { id })).agentSessionId
  expect(conversation).toBeTruthy()
  await c.request("session.stop", { id })
  await until("stopped", async () => (await c.request("session.get", { id })).status === "stopped")
  await c.request("chat.send", { id, text: "still there?" })
  await afterTurn(id, 6)
  const last = lines(claudeLog)
    .filter((l) => l.stream)
    .at(-1)
  expect(last.args).toEqual(expect.arrayContaining(["--resume", conversation]))
  const turn = lines(claudeLog)
    .filter((l) => l.turn !== undefined)
    .at(-1)
  expect(turn.turn).toBe("still there?")
  expect((await c.request("session.get", { id })).status).toBe("waiting")
})

test.skipIf(!canRun)(
  "asked in the chat, or handed off from outside, a chat moves itself: its next turn runs there",
  async () => {
    const id = (globalThis as any).chat as string
    // the agent's move_conversation, as it calls it when the user asks it in the chat.
    const plan = await c.request("session.move", { id, agent: "codex", model: "gpt-moved" })
    expect(plan.handoff).toBe(false)
    expect(plan.text).toContain("Codex (gpt-moved)")
    expect((await c.request("session.get", { id })).agent).toBe("codex")
    // a hand-off (the arco agent's hand_off, arco handoff) of a chat is the same: no new session.
    const before = (await c.request("session.list", {})).length
    const v = await c.request("session.handoff", { id, agent: "claude" })
    expect(v).toMatchObject({ id, agent: "claude" })
    expect((await c.request("session.list", {})).length).toBe(before)
    const switches = (await items(id)).filter((i) => i.kind === "notice" && i.tone === "switch").map((i) => i.text)
    expect(switches.at(-2)).toContain("Codex · gpt-moved")
    expect(switches.at(-1)).toContain("Claude Code")
  },
)

test.skipIf(!canRun)(
  "an agent whose own conversation is gone is given the whole chat; another goes on in its own, given what it missed",
  async () => {
    const id = (globalThis as any).chat as string
    const gone = (await c.request("session.get", { id })).agentSessionId
    await c.request("session.stop", { id })
    await until("stopped", async () => (await c.request("session.get", { id })).status === "stopped")
    // Claude Code no longer has it (deleted, or another machine's): it ends without answering.
    writeFileSync(lostFile, `${gone}\n`)
    await c.request("chat.send", { id, text: "do you know me?" })
    const after = await afterTurn(id, 7)
    expect(after.some((i) => i.kind === "notice" && i.text.includes("couldn't go on with its own conversation"))).toBe(
      true,
    )
    const starts = lines(claudeLog).filter((l) => l.stream)
    expect(starts.at(-2).args).toEqual(expect.arrayContaining(["--resume", gone]))
    expect(starts.at(-1).args).not.toContain("--resume")
    const given = lines(claudeLog)
      .filter((l) => l.turn !== undefined)
      .at(-1)
    expect(given.turn).toContain("taking over a conversation")
    expect(given.turn).toContain("[user] hello there")
    expect(after.at(-1)).toMatchObject({ kind: "turn", end: "completed", tokens: { input: 10, output: 5 } })
    expect((await c.request("session.get", { id })).agentSessionId).not.toBe(gone)
    // its agent has the chat's own tools, besides the sub-agent ones.
    const config = JSON.parse(starts.at(-1).args[starts.at(-1).args.indexOf("--mcp-config") + 1])
    expect(config.mcpServers.arco.env.ARCO_MCP_TOOLS).toBe("subagents,chat")

    // Codex again: its own thread, given what was said since it last answered (not what it was given before).
    const thread = lines(codexLog).filter((l) => l.appServer)[0].thread
    await c.request("chat.target", { id, agent: "codex" })
    await c.request("chat.send", { id, text: "codex again" })
    await afterTurn(id, 8)
    expect(
      lines(codexLog)
        .filter((l) => l.appServer)
        .at(-1),
    ).toMatchObject({ appServer: "thread/resume", thread })
    const caught = lines(codexLog)
      .filter((l) => l.turn !== undefined)
      .at(-1).turn
    expect(caught.startsWith("While you were away")).toBe(true)
    expect(caught).toContain("<since-your-last-turn>\n\n[now on Claude Code")
    expect(caught).toContain("[user] back again")

    // what it wasn't given, it reads: by number, or what mentions something.
    expect((await c.request("chat.read", { id, from: 1, to: 2 })).text).toContain("#1 [user] hello there")
    expect((await c.request("chat.read", { id, query: "DO YOU KNOW" })).text).toContain("[user] do you know me?")
  },
)

test.skipIf(!canRun)(
  "a chat over ACP goes on in its own conversation, without showing the agent's replay of it",
  async () => {
    const s = await c.request("chat.start", { cwd: proj, agent: "opencode", title: "acp chat" })
    await c.request("chat.send", { id: s.id, text: "first" })
    await afterTurn(s.id, 1)
    await c.request("session.stop", { id: s.id })
    await until("stopped", async () => (await c.request("session.get", { id: s.id })).status === "stopped")
    await c.request("chat.send", { id: s.id, text: "second" })
    const all = await afterTurn(s.id, 2)
    expect(all.filter((i) => i.kind === "assistant").map((i) => i.text)).toEqual([
      "you said: first (model small, 1 prompts so far)",
      "you said: second (model small, 2 prompts so far)",
    ])
  },
)
