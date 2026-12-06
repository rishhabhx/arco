/**
 * live check: a real Claude Code started outside arco, on a cheap model, shows in arco with Claude's own status
 * (spends a few tokens):
 *   bun packages/cli/test/live-external.ts
 *
 * claude runs in a hidden terminal in a throwaway repo, with your normal login; an isolated arco daemon reads its
 * records (only reads them). it should show working while claude works, needing you on its permission prompt,
 * waiting once the turn is done, and idle as soon as claude is closed.
 */
import path from "node:path"
import os from "node:os"
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { Mirror, PtyProcess } from "../../core/src/terminal/pty.ts"
import { resolveArgv } from "../../core/src/agents/adapters.ts"

const MAIN = path.resolve(import.meta.dir, "../src/main.ts")
const MODEL = process.env.LIVE_CLAUDE_MODEL ?? "haiku"
const tmp = mkdtempSync(path.join(process.env.LIVE_BASE ?? os.tmpdir(), "arco-live-ext-"))
const repo = path.join(tmp, "outside-demo")
mkdirSync(repo, { recursive: true })
const git = (...a: string[]) => Bun.spawnSync(["git", ...a], { cwd: repo, windowsHide: true })
git("init", "-q", "-b", "main")
writeFileSync(path.join(repo, "README.md"), "# outside demo\n")
git("add", "-A")
git("-c", "user.email=t@e", "-c", "user.name=t", "commit", "-qm", "init")

// arco, isolated, watching agents it didn't start.
Object.assign(process.env, {
  ARCO_HOME: path.join(tmp, "home"),
  ARCO_SOCKET: process.platform === "win32" ? `\\\\.\\pipe\\arco-live-ext-${process.pid}` : path.join(tmp, "s.sock"),
  ARCO_SELF: JSON.stringify([process.execPath, MAIN]),
})
delete process.env.ARCO_WATCH
delete process.env.ARCO_SESSION_ID
const { ArcoClient } = await import("@arco/core")
const c = await ArcoClient.connect({ client: "live" })

const t0 = Date.now()
const stamp = () => `${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s`
const say = (s: string) => console.log(`${stamp()}  ${s}`)
const failures: string[] = []
const check = (ok: boolean, what: string) => {
  say(`${ok ? "✓" : "✗"} ${what}`)
  if (!ok) failures.push(what)
}

// claude, outside arco, in a hidden terminal.
const mirror = new Mirror(120, 36)
let exited: number | null = null
const pty = new PtyProcess(mirror, {
  // asking before edits, whatever the user's own default (auto mode writes without asking).
  argv: resolveArgv(["claude", "--model", MODEL, "--permission-mode", "default"]),
  cwd: repo,
  env: {},
  cols: 120,
  rows: 36,
  onData: (d) => mirror.write(d),
  onExit: (code) => (exited = code),
})
await pty.started
say(`claude (${MODEL}) started outside arco in ${repo}`)
const screen = async () => {
  await mirror.snapshot(0)
  return mirror.screenText()
}

/** arco's view of this conversation: the external session in the demo repo. */
const ours = async () => {
  const list = await c.request("session.list", { external: true })
  return list.find((s: any) => s.kind === "external" && String(s.meta.cwd ?? s.worktreePath).includes("outside-demo"))
}
async function until<T>(
  what: string,
  get: () => Promise<T | null | undefined | false>,
  ms = 120_000,
): Promise<T | null> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const v = await get().catch(() => null)
    if (v) return v
    await Bun.sleep(300)
  }
  say(`timed out waiting for ${what}; claude's screen:`)
  for (const line of (await screen()).split("\n").filter((l) => l.trim())) console.log(`          | ${line}`)
  return null
}

// a new folder: claude asks whether to trust it. answered once: the question can stay drawn a while, and a
// second down arrow would wrap round to "No, exit".
let answeredTrust = false
const trusted = await until("claude's prompt or its trust question", async () => {
  const s = await screen()
  if (!answeredTrust && /Yes, I trust this folder|Yes, proceed/i.test(s)) {
    answeredTrust = true
    // "No, exit" comes first and is chosen: move to yes, then confirm.
    if (/❯\s*(\d\.\s*)?No/.test(s)) pty.write("\x1b[B")
    await Bun.sleep(300)
    pty.write("\r")
    await Bun.sleep(2000)
    return false
  }
  return /for shortcuts|shift\+tab to cycle|\? for help|mode on/.test(s) && s
})
check(Boolean(trusted), "claude is ready for a prompt")

const prompt = "create a file named hello.txt that contains the word hi. use your file writing tool, nothing else."
// an empty input line first (Ctrl+U): a stray key from the trust question would start the prompt.
pty.write("\x15")
await Bun.sleep(200)
pty.write(prompt)
await Bun.sleep(600)
pty.write("\r")
say("prompt sent")

// working, or, when claude reaches its prompt within arco's 3 s watch, already needing you.
const first = await until("arco to show it working", async () => {
  const s = await ours()
  return (s?.status === "working" || (s?.status === "waiting" && s.attention)) && s
})
check(
  first?.meta?.statusSource === "agent",
  `arco shows it ${first?.status === "working" ? "working" : "needing you already"}, from claude's own status (${first?.meta?.statusSource})`,
)

// claude asks before it writes a file: arco shows it needs you.
const asking = await until("claude's permission prompt", async () =>
  /Do you want to (create|make this edit|proceed)/i.test(await screen()),
)
check(Boolean(asking), "claude asks before writing the file")
const needs = await until(
  "arco to show it needs you",
  async () => {
    const s = await ours()
    return s?.status === "waiting" && s.attention && s
  },
  30_000,
)
check(
  needs?.meta?.statusSource === "agent",
  `arco shows it needs you (${needs?.attention ?? "no attention"}), from claude's own status: no hooks are installed`,
)
pty.write("1")
say("permission answered")

const done = await until("the turn to end", async () => {
  const s = await ours()
  return existsSync(path.join(repo, "hello.txt")) && s?.status === "waiting" && !s.attention && s
})
check(Boolean(done), "the turn ends: the file is written, and arco shows it waiting with nothing needed")

// claude closes: arco shows the conversation idle at once, not after 45 minutes.
pty.kill(false)
await until("claude to exit", async () => exited !== null || pty.exited, 20_000)
const idle = await until("arco to show it idle", async () => (await ours())?.status === "idle", 30_000)
check(Boolean(idle), "closed: arco shows it idle")

await c.request("daemon.stop", {}).catch(() => {})
c.close()
console.log(failures.length ? `\n${failures.length} check(s) failed` : "\nall checks passed")
process.exit(failures.length ? 1 : 0)
