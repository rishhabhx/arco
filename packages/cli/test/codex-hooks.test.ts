/**
 * Codex's own hooks in arco's Codex sessions, with a stand-in Codex (fake-codex.cjs) that, like Codex,
 * runs only the hooks its home trusts and opens on their review otherwise. arco gives them only to an
 * account that trusts them, opens the review on request, and never writes the trust itself.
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
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs"
import { codexHookArgs, codexHookCommand, codexHooksTrust } from "../../core/src/agents/codexhooks.ts"
import { removeWhenFree } from "../../core/test/support/cleanup.ts"
import { envWithBin } from "./env.ts"
import { MAIN } from "./harness.ts"
const tmp = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "arco-codex-hooks-")))
const proj = path.join(tmp, "proj")
const fakeBin = path.join(tmp, "bin")
const codexHome = path.join(tmp, "codex")
const launches = path.join(tmp, "launches.jsonl")
const win = process.platform === "win32"
const canRun = Boolean(Bun.which("node"))
const self = [process.execPath, MAIN]

const env: Record<string, string> = {
  ...envWithBin(fakeBin),
  ARCO_HOME: path.join(tmp, "home"),
  // skills of the machine's own stay out of it (Claude launches link them).
  ARCO_AGENTS_DIR: path.join(tmp, "agents"),
  ARCO_GEMINI_HOME: path.join(tmp, "gemini"),
  ARCO_SOCKET: win ? `\\\\.\\pipe\\arco-codex-hooks-${process.pid}` : path.join(tmp, "s.sock"),
  ARCO_SELF: JSON.stringify(self),
  ARCO_WATCH: "0",
  CLAUDE_CONFIG_DIR: path.join(tmp, "claude"),
  CODEX_HOME: codexHome,
  GROK_HOME: path.join(tmp, "grok"),
  FAKE_CODEX_LOG: launches,
  // hooks start late, as through a slow shell: a quick turn's end comes by notify first.
  FAKE_CODEX_HOOK_DELAY_MS: "800",
}

async function run(args: string[]) {
  const p = Bun.spawn([process.execPath, MAIN, ...args, "--json"], {
    env,
    cwd: proj,
    stdin: "ignore",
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
  const r = await run(args)
  if (r.code !== 0) throw new Error(`arco ${args.join(" ")} exited ${r.code}: ${JSON.stringify(r.err)}`)
  return r.out
}
async function until<T>(
  what: string,
  fn: () => T | undefined | null | false | Promise<T | undefined | null | false>,
  ms = 30000,
): Promise<T> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const v = await fn()
    if (v) return v
    await Bun.sleep(200)
  }
  throw new Error(`timed out waiting for ${what}`)
}
const session = async (id: string) => (await arco("ls")).sessions.find((s: any) => s.id === id)
const launch = (id: string) =>
  until(`${id}'s launch`, () => {
    if (!existsSync(launches)) return null
    return readFileSync(launches, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l))
      .find((l) => l.session === id)
  })

beforeAll(() => {
  mkdirSync(proj, { recursive: true })
  mkdirSync(fakeBin, { recursive: true })
  mkdirSync(codexHome, { recursive: true })
  const script = path.join(fakeBin, "fake-codex.cjs")
  copyFileSync(path.join(import.meta.dir, "fakes", "fake-codex.cjs"), script)
  if (win) writeFileSync(path.join(fakeBin, "codex.cmd"), `@ECHO off\r\nnode "%dp0%\\fake-codex.cjs" %*\r\n`)
  else {
    writeFileSync(path.join(fakeBin, "codex"), `#!/bin/sh\nexec node "${script}" "$@"\n`)
    chmodSync(path.join(fakeBin, "codex"), 0o755)
  }
})

afterAll(async () => {
  await run(["daemon", "stop"])
  await Bun.sleep(500)
  await removeWhenFree(tmp)
}, 30000)

setDefaultTimeout(90_000)

test("arco's Codex hook commands are quoted for the shell Codex runs them with, and trust is read, never written", () => {
  expect(codexHookCommand(["C:\\Program Files\\arco\\arco.exe"], "Stop", "win32")).toBe(
    "& 'C:\\Program Files\\arco\\arco.exe' 'hook' 'codex' 'Stop'",
  )
  expect(codexHookCommand(["C:\\it's\\arco.exe"], "Stop", "win32")).toBe(
    "& 'C:\\it''s\\arco.exe' 'hook' 'codex' 'Stop'",
  )
  expect(codexHookCommand(["/opt/my tools/arco"], "Stop", "linux")).toBe('"/opt/my tools/arco" hook codex Stop')
  const flags = codexHookArgs(self)
  expect(flags.filter((f) => f === "-c")).toHaveLength(5)
  expect(flags.find((f) => f.startsWith("hooks.Interrupt="))).toContain("timeout = 3, async = true")

  const h = path.join(tmp, "trust-home")
  mkdirSync(h, { recursive: true })
  expect(codexHooksTrust(h, self)).toMatchObject({ state: "untrusted", trusted: 0, total: 5 })
  // trusted for another arco: Codex would ask again.
  writeFileSync(
    path.join(h, "config.toml"),
    `[hooks.state.'C:\\<session-flags>\\config.toml:stop:0:0']\ntrusted_hash = "sha256:00"\n`,
  )
  expect(codexHooksTrust(h, self).state).toBe("changed")
  writeFileSync(path.join(h, "config.toml"), "not = [toml")
  expect(codexHooksTrust(h, self).error).toContain("doesn't parse")
})

test.skipIf(!canRun)(
  "until an account trusts them, Codex starts without arco's hooks and its turns end by notify",
  async () => {
    const st = await arco("hooks", "status", "--agent", "codex")
    expect(st.accounts).toEqual([
      expect.objectContaining({ account: "codex:default", state: "untrusted", trusted: 0, total: 5 }),
    ])

    const s = (await arco("new", "--agent", "codex", "--title", "plain", "look around [ask]")).session
    const l = await launch(s.id)
    expect(l.hooks).toEqual([])
    // with no hooks, an approval it waits on is read from the screen.
    await until("the approval prompt", async () => (await session(s.id))?.attention === "permission")
    await arco("send", s.id, "--keys", "y")
    const done = await until("the turn to end", async () => {
      const x = await session(s.id)
      return (
        x?.status === "waiting" &&
        x.attention === null &&
        x.meta.lastMessage === "Report: looked around, changed nothing" &&
        x
      )
    })
    expect(done.meta.statusSource).not.toBe("hooks")
    await arco("stop", s.id)

    // (other checks may fail on a test machine: only this one matters here.)
    const doc = (await run(["doctor"])).out
    const check = doc.checks.find((c: any) => c.id === "codexhooks:codex:default")
    expect(check).toMatchObject({ status: "info", fix: "arco hooks install --agent codex" })
    // nothing of arco's went into Codex's config.
    expect(existsSync(path.join(codexHome, "config.toml"))).toBe(false)
  },
)

test.skipIf(!canRun)(
  "the review opens Codex on its review of arco's hooks, and ends once Codex trusts them",
  async () => {
    const r = await arco("hooks", "install", "--agent", "codex")
    expect(r.account).toBe("codex:default")
    expect(r.session.kind).toBe("login")
    await until("the review", async () => (await session(r.session.id))?.meta.blocker === "hooks review")
    // "Trust all and continue" (2, then Enter): Codex records the trust, and the review session ends.
    await arco("send", r.session.id, "--keys", "2")
    await arco("send", r.session.id, "--keys", "\r")
    await until(
      "the review to end",
      async () => !["starting", "working", "waiting"].includes((await session(r.session.id))?.status),
    )
    const st = await arco("hooks", "status", "--agent", "codex")
    expect(st.accounts[0]).toMatchObject({ state: "trusted", trusted: 5 })
    expect(readFileSync(path.join(codexHome, "config.toml"), "utf8")).toContain("<session-flags>")

    const again = await arco("hooks", "install", "--agent", "codex")
    expect(again.session).toBeNull()
    const refused = await run(["hooks", "uninstall", "--agent", "codex"])
    expect([refused.code, refused.err.reason]).toEqual([2, "invalid_arguments"])
  },
)

test.skipIf(!canRun)(
  "once trusted, Codex's hooks report the turn, a permission prompt and its answer, and Esc",
  async () => {
    const s = (await arco("new", "--agent", "codex", "--title", "hooked", "look around")).session
    const l = await launch(s.id)
    expect(l.hooks).toEqual(["SessionStart", "UserPromptSubmit", "PermissionRequest", "Stop", "Interrupt"])
    // a quick turn can end by notify before its hooks (through the shell) arrive; then they take over.
    const first = await until("the turn to end, with the hooks reporting", async () => {
      const x = await session(s.id)
      return (
        x?.status === "waiting" &&
        x.meta.lastMessage === "Report: looked around, changed nothing" &&
        x.meta.statusSource === "hooks" &&
        x
      )
    })
    expect(first.agentSessionId).toMatch(/^019a0000-0000-7000-8000-/)

    await arco("send", s.id, "now do it [ask]")
    await until("the permission prompt", async () => (await session(s.id))?.attention === "permission")
    await arco("send", s.id, "--keys", "y")
    // the prompt gone: working on, or (on a slow machine, between two looks) already done with that turn.
    await until("the answer to be seen", async () => {
      const x = await session(s.id)
      return (
        x?.attention === null && (x.status === "working" || Number(x.meta.turnEndedAt) > Number(first.meta.turnEndedAt))
      )
    })
    const second = await until("the turn to end", async () => {
      const x = await session(s.id)
      return x?.status === "waiting" && Number(x.meta.turnEndedAt) > Number(first.meta.turnEndedAt) && x
    })

    await arco("send", s.id, "take a look [interrupt]")
    await until("the cut-short turn to end", async () => {
      const x = await session(s.id)
      return x?.status === "waiting" && Number(x.meta.turnEndedAt) > Number(second.meta.turnEndedAt)
    })
    await arco("stop", s.id)
  },
)
