/**
 * conversations arco is done with: a session it removed, and an agent it didn't start that was taken off the list.
 * their records stay where the agent keeps them, so the watcher finds them again; arco doesn't list them (as agents it
 * didn't start) unless they go on.
 */
import { afterAll, beforeAll, expect, test } from "bun:test"
import path from "node:path"
import os from "node:os"
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, utimesSync, writeFileSync } from "node:fs"
import { Store } from "../../core/src/platform/store.ts"
import { removeWhenFree } from "../../core/test/support/cleanup.ts"
import type { SessionInfo } from "../../core/src/types.ts"
import { cli, isolatedEnv } from "./harness.ts"

const tmp = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "arco-forget-")))
const folder = path.join(tmp, "law")
const env = isolatedEnv(tmp, "forget", { watch: true })
const { run, arco } = cli(env, () => folder)

const MINE = "aaaaaaaa-1111-4111-8111-000000000001"
const OUTSIDE = "bbbbbbbb-2222-4222-8222-000000000002"
const BUSY = "cccccccc-3333-4333-8333-000000000003"
const jsonl = (rows: object[]) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n"

/** a Claude Code conversation in folder, as Claude Code keeps it; working: its last turn hasn't ended. */
function transcript(id: string, title: string, working = false): string {
  const dir = path.join(env.CLAUDE_CONFIG_DIR, "projects", folder.replace(/[^a-zA-Z0-9]/g, "-"))
  mkdirSync(dir, { recursive: true })
  const base = { sessionId: id, cwd: folder, gitBranch: "main", entrypoint: "cli", version: "2.1.0" }
  const at = (ago: number) => new Date(Date.now() - ago).toISOString()
  const file = path.join(dir, `${id}.jsonl`)
  writeFileSync(
    file,
    jsonl([
      { ...base, type: "user", timestamp: at(60_000), message: { role: "user", content: title } },
      ...(working
        ? []
        : [
            {
              ...base,
              type: "assistant",
              timestamp: at(50_000),
              message: {
                id: `m-${id}`,
                model: "claude-haiku-5-5",
                stop_reason: "end_turn",
                usage: { input_tokens: 10, output_tokens: 5 },
              },
            },
          ]),
    ]),
  )
  return file
}

const listed = async (agentSessionId: string) =>
  ((await arco("ls")).sessions as SessionInfo[]).find((s) => s.agentSessionId === agentSessionId)
async function waitFor<T>(fn: () => Promise<T | undefined>, ms = 20000): Promise<T> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const v = await fn()
    if (v) return v
    await Bun.sleep(300)
  }
  throw new Error("timed out")
}
/** long enough for the watcher (every 3 s) to read the records twice. */
const twoScans = () => Bun.sleep(7000)

let mineFile = ""
beforeAll(() => {
  mkdirSync(folder, { recursive: true })
  mineFile = transcript(MINE, "AGENTS.md repository instructions")
  // a session arco started in that folder (no worktree of its own), its conversation the one above.
  const store = new Store(path.join(env.ARCO_HOME, "arco.db"))
  const now = Date.now() - 30_000
  store.insertSession({
    id: "mine01",
    title: "write AGENTS.md",
    kind: "task",
    agent: "claude",
    accountId: "claude:default",
    repoPath: null,
    worktreePath: folder,
    branch: null,
    baseRef: null,
    status: "stopped",
    attention: null,
    done: true,
    agentSessionId: MINE,
    pid: null,
    exitCode: null,
    prompt: null,
    parentId: null,
    createdAt: now,
    updatedAt: now,
    lastActivityAt: now,
    attached: 0,
    cols: 120,
    rows: 32,
    meta: { statusSource: "hooks" },
  })
  store.db.close()
})
afterAll(async () => {
  await run("daemon", "stop")
  await Bun.sleep(500)
  await removeWhenFree(tmp)
}, 30000)

test("a session arco removed isn't listed again as an agent it didn't start, until its conversation goes on", async () => {
  transcript(OUTSIDE, "fix the flaky test")
  // the watcher has read the folder's records: the outside one is listed, and arco's own is still its session.
  await waitFor(() => listed(OUTSIDE))
  expect((await listed(MINE))?.id).toBe("mine01")

  expect(await arco("rm", "mine01")).toEqual({ removed: "mine01", external: false })
  await twoScans()
  expect(await listed(MINE)).toBeUndefined()

  // resumed in a terminal: it's an agent arco didn't start now.
  appendFileSync(
    mineFile,
    jsonl([
      {
        sessionId: MINE,
        cwd: folder,
        entrypoint: "cli",
        type: "user",
        timestamp: new Date().toISOString(),
        message: { role: "user", content: "one more thing" },
      },
    ]),
  )
  const later = new Date(Date.now() + 120_000)
  utimesSync(mineFile, later, later)
  expect((await waitFor(() => listed(MINE))).kind).toBe("external")
}, 60000)

test("an agent arco didn't start comes off the list, and stays off until it goes on; one at work stays", async () => {
  const s = await waitFor(() => listed(OUTSIDE))
  expect(s.kind).toBe("external")
  expect(await arco("rm", s.id)).toEqual({ removed: s.id, external: true })
  expect(await listed(OUTSIDE)).toBeUndefined()
  await twoScans()
  expect(await listed(OUTSIDE)).toBeUndefined()

  transcript(BUSY, "refactor the parser", true)
  const busy = await waitFor(() => listed(BUSY))
  expect(busy.status).toBe("working")
  const r = await run("rm", busy.id)
  expect(r.code).toBe(1)
  expect(r.err.reason).toBe("external_session")
  expect(await listed(BUSY)).toBeDefined()
}, 60000)
