/**
 * an arco agent from before its chat (one that ran in a terminal), found in arco's store: it isn't the arco agent any
 * more. asking for the arco agent doesn't give it (a message to it would fail: it isn't a chat), and starting the arco
 * agent puts it out of the way, its conversation kept in its session, for a chat in its place.
 */
import { afterAll, beforeAll, expect, test } from "bun:test"
import path from "node:path"
import os from "node:os"
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs"
import { Store } from "../../core/src/platform/store.ts"
import { removeWhenFree } from "../../core/test/support/cleanup.ts"
import type { SessionInfo } from "../../core/src/types.ts"
import { cli, installFake, isolatedEnv } from "./harness.ts"

const tmp = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "arco-agent-upgrade-")))
const home = path.join(tmp, "home")
const fakeBin = path.join(tmp, "bin")
const canRun = Boolean(Bun.which("node"))
const env = isolatedEnv(tmp, "agent-upgrade", { bin: fakeBin })
const { run, arco } = cli(env, () => tmp)

beforeAll(() => {
  installFake(fakeBin, "claude", "fake-claude.cjs")
  mkdirSync(path.join(home, "agent"), { recursive: true })
  // the arco agent as an arco before its chat kept it: a terminal session, marked as the arco agent.
  const store = new Store(path.join(home, "arco.db"))
  const now = Date.now() - 60_000
  const old: SessionInfo = {
    id: "oldagt",
    title: "arco agent",
    kind: "task",
    agent: "claude",
    accountId: "claude:default",
    repoPath: null,
    worktreePath: path.join(home, "agent"),
    branch: null,
    baseRef: null,
    status: "stopped",
    attention: null,
    done: false,
    agentSessionId: "11111111-2222-3333-4444-555555555555",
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
    meta: { orchestrator: true, statusSource: "hooks" },
  }
  store.insertSession(old)
  store.db.close()
})
afterAll(async () => {
  await run("daemon", "stop")
  await Bun.sleep(500)
  await removeWhenFree(tmp)
}, 30000)

test.skipIf(!canRun)(
  "an arco agent from before its chat gives way to a chat, which takes a message",
  async () => {
    // asked for, it isn't there: a client would otherwise write to it as to a chat.
    expect((await arco("agent", "status")).session).toBeNull()
    const s = (await arco("agent")).session
    expect(s.id).not.toBe("oldagt")
    expect(s.meta).toMatchObject({ orchestrator: true, transport: "chat" })
    const old = (await arco("ls")).sessions.find((x: any) => x.id === "oldagt")
    expect(old.meta.orchestrator).toBe(false)
    expect(old.agentSessionId).toBe("11111111-2222-3333-4444-555555555555")
    expect(await arco("agent", "say", "still with me?")).toMatchObject({ session: s.id, reply: "ok: still with me?" })
  },
  60000,
)
