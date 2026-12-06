/**
 * arco-hook (crates/arco-hook) against `arco hook`: given the same arguments, environment and input, a daemon
 * receives the same requests from both, nothing when neither should report, and neither holds the agent up.
 * runs once arco-hook is built (`cargo build -p arco-hook`), or with ARCO_HOOK naming a build; CI also runs the
 * whole suite with it as every session's hook.
 */
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test"
import path from "node:path"
import os from "node:os"
import net from "node:net"
import { existsSync, mkdtempSync, realpathSync } from "node:fs"
import { encodeJson, FrameDecoder, FRAME_JSON } from "../../core/src/protocol.ts"
import { pipeName } from "../../core/src/platform/paths.ts"
import { removeWhenFree } from "../../core/test/support/cleanup.ts"
import { MAIN } from "./harness.ts"

const win = process.platform === "win32"
const built = path.resolve(import.meta.dir, "../../../target/debug", win ? "arco-hook.exe" : "arco-hook")
const hookArgv: string[] = process.env.ARCO_HOOK ? JSON.parse(process.env.ARCO_HOOK) : [built]
const runs = existsSync(hookArgv[0]!)
const tmp = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "arco-hook-binary-")))
const sock = win ? `\\\\.\\pipe\\arco-hook-binary-${process.pid}` : path.join(tmp, "s.sock")

/** a stand-in daemon: it notes every request and answers it (or, when told to, answers nothing). */
interface Seen {
  method: string
  params: any
}
let seen: Seen[] = []
let silent = false
const servers: net.Server[] = []
function serve(where: string) {
  const server = net.createServer((s) => {
    const decoder = new FrameDecoder()
    s.on("error", () => {})
    s.on("data", (chunk: Buffer) => {
      for (const f of decoder.push(new Uint8Array(chunk))) {
        if (f.type !== FRAME_JSON || f.msg.t !== "req") continue
        seen.push({ method: f.msg.method, params: f.msg.params })
        if (!silent) s.write(encodeJson({ t: "res", id: f.msg.id, ok: true, result: { ok: true } }))
      }
    })
  })
  servers.push(server)
  return new Promise<void>((resolve) => server.listen(where, () => resolve()))
}

const base: Record<string, string> = {}
for (const [k, v] of Object.entries(process.env))
  if (v !== undefined && !["ARCO_SESSION_ID", "ARCO_HELPER", "TERM_PROGRAM", "CLAUDE_CODE_ENTRYPOINT"].includes(k))
    base[k] = v
Object.assign(base, { ARCO_HOME: path.join(tmp, "home"), ARCO_SOCKET: sock })

/** one hook: its exit code, what it printed, how long it took, and what the stand-in daemon received. */
async function hook(argv: string[], args: string[], opts: { env?: Record<string, string>; input?: string } = {}) {
  seen = []
  const t = performance.now()
  const p = Bun.spawn([...argv, "hook", ...args], {
    env: { ...base, ...opts.env },
    stdin: opts.input === undefined ? "ignore" : new Blob([opts.input]),
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  })
  const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited])
  const ms = performance.now() - t
  // what arrived, without what differs by process (its pid).
  const got = seen.map((r) => (r.method === "hello" ? { method: "hello", client: r.params?.client } : r))
  return { code, out, ms, got }
}
const ts = [process.execPath, MAIN]

beforeAll(() => serve(sock))
afterEach(() => {
  silent = false
})
afterAll(async () => {
  for (const s of servers) s.close()
  await removeWhenFree(tmp)
})

const CASES: [string, string[], { env?: Record<string, string>; input?: string }][] = [
  [
    "a session's Stop",
    ["claude", "Stop"],
    { env: { ARCO_SESSION_ID: "ab12cd" }, input: '{"last_assistant_message":"done"}' },
  ],
  [
    "an outside session in VS Code",
    ["claude", "Notification", "--external"],
    { env: { TERM_PROGRAM: "vscode" }, input: '{"message":"hi"}' },
  ],
  [
    "Claude Code's VS Code entrypoint",
    ["claude", "Stop", "--external"],
    { env: { CLAUDE_CODE_ENTRYPOINT: "claude-vscode" }, input: "{}" },
  ],
  [
    "a global hook inside a session",
    ["claude", "Stop", "--external"],
    { env: { ARCO_SESSION_ID: "ab12cd" }, input: "{}" },
  ],
  [
    "a run arco made for itself",
    ["claude", "Stop"],
    { env: { ARCO_HELPER: "1", ARCO_SESSION_ID: "ab12cd" }, input: "{}" },
  ],
  ["grok outside a session", ["grok", "Stop"], { input: "{}" }],
  ["grok in a session", ["grok", "Stop"], { env: { ARCO_SESSION_ID: "ab12cd" }, input: '{"x":[1,2]}' }],
  ["Codex's notify", ["codex", "notify", '{"type":"agent-turn-complete","last-assistant-message":"ok"}'], {}],
  ["input that isn't JSON", ["claude", "Stop"], { env: { ARCO_SESSION_ID: "ab12cd" }, input: "not json at all" }],
  ["no input", ["claude", "SessionStart"], { env: { ARCO_SESSION_ID: "ab12cd" }, input: "" }],
  ["text outside ASCII", ["claude", "Stop"], { env: { ARCO_SESSION_ID: "ab12cd" }, input: '{"m":"é 世界 🚀"}' }],
  ["an empty session id", ["claude", "Stop"], { env: { ARCO_SESSION_ID: "" }, input: '{"a":1}' }],
  ["no event", ["claude"], { input: "{}" }],
]

for (const [name, args, opts] of CASES) {
  test.skipIf(!runs)(`arco-hook sends what arco hook sends: ${name}`, async () => {
    const a = await hook(ts, args, opts)
    const b = await hook(hookArgv, args, opts)
    expect(b.got).toEqual(a.got)
    expect([a.code, a.out, b.code, b.out]).toEqual([0, "", 0, ""])
  })
}

test.skipIf(!runs)("a megabyte of input arrives whole", async () => {
  const big = JSON.stringify({ text: "x".repeat(1024 * 1024) })
  const b = await hook(hookArgv, ["claude", "Stop"], { env: { ARCO_SESSION_ID: "ab12cd" }, input: big })
  expect((b.got[1] as Seen | undefined)?.params.payload.text.length).toBe(1024 * 1024)
})

test.skipIf(!runs)("with no ARCO_SOCKET it finds the daemon where arco does, from the home and the user", async () => {
  const home = path.join(tmp, "default-home")
  const where = win ? pipeName(os.userInfo().username, home) : path.join(home, "arcod.sock")
  if (!win) Bun.spawnSync(["mkdir", "-p", home])
  await serve(where)
  const env = { ARCO_SOCKET: "", ARCO_HOME: home, ARCO_SESSION_ID: "ab12cd" }
  const a = await hook(ts, ["claude", "Stop"], { env, input: "{}" })
  const b = await hook(hookArgv, ["claude", "Stop"], { env, input: "{}" })
  expect(a.got.map((r) => r.method)).toEqual(["hello", "hook"])
  expect(b.got).toEqual(a.got)
})

test.skipIf(!runs)("no daemon: it returns at once, quietly", async () => {
  const b = await hook(hookArgv, ["claude", "Stop"], {
    env: { ARCO_SOCKET: win ? `\\\\.\\pipe\\arco-hook-none-${process.pid}` : path.join(tmp, "none.sock") },
    input: "{}",
  })
  expect([b.code, b.out]).toEqual([0, ""])
  expect(b.ms).toBeLessThan(2000)
})

test.skipIf(!runs)(
  "a daemon that never answers lets it go within a few seconds",
  async () => {
    silent = true
    const b = await hook(hookArgv, ["claude", "Stop"], { env: { ARCO_SESSION_ID: "ab12cd" }, input: "{}" })
    expect([b.code, b.out]).toEqual([0, ""])
    expect(b.ms).toBeGreaterThan(4500)
    expect(b.ms).toBeLessThan(8000)
    expect(b.got.map((r) => r.method)).toEqual(["hello", "hook"])
  },
  15_000,
)

test.skipIf(!runs)(
  "it takes a fraction of arco's own time",
  async () => {
    const median = async (argv: string[]) => {
      const times: number[] = []
      for (let i = 0; i < 7; i++)
        times.push((await hook(argv, ["claude", "Stop"], { env: { ARCO_SESSION_ID: "ab12cd" }, input: "{}" })).ms)
      return times.sort((x, y) => x - y)[3]!
    }
    const fast = await median(hookArgv)
    const slow = await median(ts)
    console.log(`hook: arco-hook ${fast.toFixed(1)} ms, arco hook ${slow.toFixed(1)} ms (median of 7)`)
    expect(fast).toBeLessThan(slow)
  },
  60_000,
)
