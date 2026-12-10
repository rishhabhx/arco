/**
 * what a chat does with messages beyond sending one, end to end through the daemon with a stand-in Claude Code: a
 * message written while a turn is under way waits (queued) and can be taken back or sent now; one sent to steer ends
 * the turn and goes in at once; an edit from an earlier message sets aside what came after and gives a new
 * conversation the chat before it; a fork goes on from a reply in a new chat; and @ and # mentions are offered while
 * writing and explained to the agent with the message.
 */
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test"
import path from "node:path"
import os from "node:os"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { removeWhenFree } from "../../core/test/support/cleanup.ts"
import { cli, installFake, isolatedEnv } from "./harness.ts"

const tmp = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "arco-chatf-")))
const proj = path.join(tmp, "proj")
const fakeBin = path.join(tmp, "bin")
const claudeLog = path.join(tmp, "claude.log")
const canRun = Boolean(Bun.which("node"))
const env = isolatedEnv(tmp, "chatf", { bin: fakeBin, extra: { FAKE_CLAUDE_LOG: claudeLog } })
const { run, arco } = cli(env, () => proj)

let c: any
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
    await Bun.sleep(100)
  }
  throw new Error(`timed out waiting for ${what}`)
}
const items = async (id: string) => (await c.request("chat.items", { id })).items as any[]
const turns = async (id: string) => (await items(id)).filter((i) => i.kind === "turn")
const afterTurn = (id: string, n: number) =>
  until(`turn ${n}`, async () => ((await turns(id)).length >= n ? items(id) : null))
const said = (list: any[]) => list.filter((i) => i.kind === "assistant" && !i.rewound).map((i) => i.text)
/** what the stand-in was given, turn by turn. */
const given = () =>
  existsSync(claudeLog)
    ? readFileSync(claudeLog, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l))
        .filter((l) => typeof l.turn === "string")
        .map((l) => l.turn as string)
    : []
const git = (cwd: string, ...a: string[]) => Bun.spawnSync(["git", ...a], { cwd, stdout: "pipe" })

beforeAll(async () => {
  mkdirSync(path.join(proj, "src"), { recursive: true })
  git(proj, "init", "-q", "-b", "main")
  writeFileSync(path.join(proj, "src", "notes.txt"), "notes\n")
  writeFileSync(path.join(proj, "README.md"), "# proj\n")
  installFake(fakeBin, "claude", "fake-claude.cjs")
  await arco("ls")
  c = await client()
  await c.request("subscribe")
})
afterAll(async () => {
  c?.close()
  await run("daemon", "stop")
  await Bun.sleep(500)
  await removeWhenFree(tmp)
}, 30000)
setDefaultTimeout(60_000)

test.skipIf(!canRun)(
  "a message written mid-turn waits; it can be taken back, or sent now, which ends the turn",
  async () => {
    const s = await c.request("chat.start", { cwd: proj, agent: "claude", title: "queue" })
    // the stand-in waits on an approval: a turn under way.
    await c.request("chat.send", { id: s.id, text: "ask Bash" })
    await until("the approval", async () => (await items(s.id)).find((i) => i.kind === "approval"))
    await c.request("chat.send", { id: s.id, text: "second" })
    await c.request("chat.send", { id: s.id, text: "third" })
    const waiting = (await items(s.id)).filter((i) => i.kind === "user" && i.queued)
    expect(waiting.map((i) => i.text)).toEqual(["second", "third"])

    // taken back: never sent, its text returned to write again.
    const back = await c.request("chat.withdraw", { id: s.id, item: waiting[1].id })
    expect(back.text).toBe("third")
    expect((await items(s.id)).find((i) => i.id === waiting[1].id)).toMatchObject({ withdrawn: true, queued: false })

    // sent now: what the turn asked is refused, the turn ends, and it goes in.
    await c.request("chat.sendNow", { id: s.id, item: waiting[0].id })
    const done = await afterTurn(s.id, 2)
    expect(done.find((i) => i.kind === "approval").status).toBe("denied")
    expect(said(done)).toEqual(["Bash was denied", "ok: second"])
    expect(done.find((i) => i.id === waiting[0].id).queued).toBe(false)
    expect(given()).not.toContain("third")
    // the one taken back can't be taken back again.
    const again = await c.request("chat.withdraw", { id: s.id, item: waiting[1].id }).catch((e: any) => e)
    expect(String(again?.message ?? again)).toContain("isn't waiting")

    // steer: the turn under way ends now and this goes in at once.
    await c.request("chat.send", { id: s.id, text: "ask Edit" })
    await until("another approval", async () =>
      (await items(s.id)).find((i) => i.kind === "approval" && i.tool === "Edit" && i.status === "pending"),
    )
    await c.request("chat.send", { id: s.id, text: "steered", steer: true })
    const steered = await afterTurn(s.id, 4)
    expect(said(steered).slice(-2)).toEqual(["Edit was denied", "ok: steered"])
  },
)

test.skipIf(!canRun)(
  "an edit from an earlier message sets aside what came after; a fork goes on from a reply",
  async () => {
    const s = await c.request("chat.start", { cwd: proj, agent: "claude", title: "edits" })
    await c.request("chat.send", { id: s.id, text: "one" })
    await afterTurn(s.id, 1)
    await c.request("chat.send", { id: s.id, text: "two" })
    const before = await afterTurn(s.id, 2)
    const two = before.find((i) => i.kind === "user" && i.text === "two")
    const replyOne = before.find((i) => i.kind === "assistant" && i.text === "ok: one")

    await c.request("chat.rewind", { id: s.id, item: two.id, text: "two, said better" })
    const after = await afterTurn(s.id, 3)
    // "two", its reply and its turn are set aside, kept in the log.
    expect(after.find((i) => i.id === two.id).rewound).toBe(true)
    expect(after.filter((i) => i.kind === "assistant" && i.rewound).map((i) => i.text)).toEqual(["ok: two"])
    // the new conversation is given the chat before the edit, and not what was set aside.
    const prompt = given().at(-1)!
    expect(prompt).toContain("changed one of their earlier messages")
    expect(prompt).toContain("[user] one")
    expect(prompt).not.toContain("[user] two\n")
    expect(prompt.trim().endsWith("two, said better")).toBe(true)
    expect(said(after)).toEqual(["ok: one", expect.stringContaining("two, said better")])

    // an edit needs one of the user's messages.
    const bad = await c.request("chat.rewind", { id: s.id, item: replyOne.id, text: "x" }).catch((e: any) => e)
    expect(String(bad?.message ?? bad)).toContain("one of your messages")

    // a fork from the first reply: a new chat with the conversation up to it, on the same agent.
    const f = await c.request("chat.fork", { id: s.id, item: replyOne.id })
    expect(f.id).not.toBe(s.id)
    expect(f).toMatchObject({ agent: "claude", worktreePath: proj })
    expect(f.meta.transport).toBe("chat")
    const forked = await items(f.id)
    expect(forked.map((i) => i.kind)).toEqual(["user", "assistant", "notice"])
    expect(forked.at(-1).text).toContain("forked from “edits” at #2")
    await c.request("chat.send", { id: f.id, text: "and in the fork?" })
    await afterTurn(f.id, 1)
    const forkPrompt = given().at(-1)!
    expect(forkPrompt).toContain("forked in arco from another of the user's chats")
    expect(forkPrompt).toContain("[user] one")
    expect(forkPrompt.trim().endsWith("and in the fork?")).toBe(true)
    // the chat it came from is as it was.
    expect((await turns(s.id)).length).toBe(3)
  },
)

test.skipIf(!canRun)(
  "@ and # mentions are offered while writing, and explained to the agent with the message",
  async () => {
    const s = await c.request("chat.start", { cwd: proj, agent: "claude", title: "mentions" })
    const other = await c.request("chat.start", { cwd: proj, agent: "claude", title: "the other one" })
    const files = await c.request("chat.mentions", { id: s.id, sigil: "@", query: "note" })
    expect(files.map((x: any) => x.insert)).toContain("@src/notes.txt")
    const sessions = await c.request("chat.mentions", { id: s.id, sigil: "@", query: "other" })
    expect(sessions[0]).toMatchObject({ kind: "session", insert: `@${other.id}` })
    // no gh here: no pull requests to offer.
    expect(Array.isArray(await c.request("chat.mentions", { id: s.id, sigil: "#", query: "" }))).toBe(true)

    await c.request("chat.send", { id: s.id, text: `look at @src/notes.txt and @${other.id}, and @nothing-here` })
    const done = await afterTurn(s.id, 1)
    // shown as written.
    expect(done.find((i) => i.kind === "user").text).toBe(`look at @src/notes.txt and @${other.id}, and @nothing-here`)
    const prompt = given().at(-1)!
    expect(prompt).toContain("[arco: what this message mentions]")
    expect(prompt).toContain(`- @src/notes.txt: file ${path.join(proj, "src", "notes.txt")}`)
    expect(prompt).toContain(`- @${other.id}: arco session "the other one"`)
    expect(prompt).not.toContain("@nothing-here:")
  },
)
