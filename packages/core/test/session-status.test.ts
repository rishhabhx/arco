/**
 * a session's status from its screen and its agent's records (onOutput in daemon/processes.ts, applyObserved in
 * daemon/watching.ts), with a stand-in daemon: OpenCode, which has no hooks, read before and after it shows
 * anything.
 */
import { afterEach, expect, test } from "bun:test"
import { applyObserved } from "../src/daemon/watching.ts"
import { onOutput } from "../src/daemon/processes.ts"
import type { Observed } from "../src/records/observed.ts"

const running: any[] = []
afterEach(() => {
  for (const rt of running.splice(0)) {
    clearTimeout(rt.idleTimer)
    clearTimeout(rt.probeTimer)
  }
})

/** an OpenCode session arco has just started, and a daemon that only records what's patched. */
function starting() {
  const rt: any = {
    info: { id: "s1", agent: "opencode", status: "starting", attention: null, agentSessionId: "ses_1", meta: {} },
    pty: { exited: false, answersQueries: true },
    phase: "agent",
    channels: [],
    replyGate: { noteOutput() {} },
    recordsStatus: false,
    heardFromAgent: false,
    idleTimer: null,
    probeTimer: null,
    turnPrompt: null,
    spawnedAt: Date.now(),
    lastProbeAt: 0,
    mirror: { snapshot: async () => "", screenText: () => "" },
  }
  running.push(rt)
  const d: any = { patch: (r: any, p: any) => Object.assign(r.info, p) }
  return { d, rt }
}

const records = (status: Observed["status"]): Observed => ({
  key: "opencode:ses_1",
  agent: "opencode",
  accountId: "opencode:default",
  nativeId: "ses_1",
  cwd: "/work",
  title: null,
  branch: null,
  where: null,
  status,
  startedAt: Date.now(),
  lastActivityAt: Date.now(),
  usage: null,
  source: "opencode.db",
  turnEndedAt: null,
  turnError: null,
})

test("records read before the agent shows anything leave it to its screen: working, then waiting once quiet", async () => {
  const { d, rt } = starting()
  // a new session reads as waiting in its records before its first turn.
  applyObserved(d, rt, records("waiting"))
  expect([rt.info.status, rt.recordsStatus]).toEqual(["starting", false])
  onOutput(d, rt, new TextEncoder().encode("ready"))
  expect(rt.info.status).toBe("working")
  await Bun.sleep(2800)
  expect(rt.info.status).toBe("waiting")
}, 10_000)

test("records that say a starting agent is working are taken at their word", () => {
  const { d, rt } = starting()
  applyObserved(d, rt, records("working"))
  expect([rt.info.status, rt.info.meta.statusSource, rt.recordsStatus]).toEqual(["working", "records", true])
})
