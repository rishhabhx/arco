/**
 * arco hooks install / uninstall / status against an isolated Claude config dir: the user's own
 * hooks and settings survive, re-installing doesn't duplicate, the installed command really runs,
 * uninstall restores the file, and a broken settings file is never touched.
 */
import { afterAll, beforeAll, expect, test } from "bun:test"
import path from "node:path"
import os from "node:os"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { removeWhenFree } from "../../core/test/support/cleanup.ts"

const MAIN = path.resolve(import.meta.dir, "../src/main.ts")
const tmp = mkdtempSync(path.join(os.tmpdir(), "arco-hooks-"))
const claudeDir = path.join(tmp, "claude")
const settings = path.join(claudeDir, "settings.json")
const win = process.platform === "win32"
const env = {
  ...process.env,
  ARCO_HOME: path.join(tmp, "home"),
  // Skills of the machine's own stay out of it (Claude launches link them).
  ARCO_AGENTS_DIR: path.join(tmp, "agents"),
  ARCO_GEMINI_HOME: path.join(tmp, "gemini"),
  ARCO_SOCKET: win ? `\\\\.\\pipe\\arco-hooks-${process.pid}` : path.join(tmp, "s.sock"),
  ARCO_SELF: JSON.stringify([process.execPath, MAIN]),
  ARCO_WATCH: "0",
  CLAUDE_CONFIG_DIR: claudeDir,
}
delete (env as any).ARCO_SESSION_ID

const original = {
  model: "opus",
  permissions: { allow: ["Bash(git status)"] },
  hooks: {
    Stop: [{ hooks: [{ type: "command", command: "echo my own stop hook", timeout: 5 }] }],
    PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "my-linter" }] }],
  },
}

async function run(...args: string[]) {
  const p = Bun.spawn([process.execPath, MAIN, ...args, "--json"], { env, cwd: tmp, stdout: "pipe", stderr: "pipe" })
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  return {
    code,
    out: out.trim() ? JSON.parse(out) : null,
    err: err.trim() ? JSON.parse(err.trim().split("\n").pop()!) : null,
  }
}
const read = () => JSON.parse(readFileSync(settings, "utf8"))

beforeAll(() => {
  mkdirSync(claudeDir, { recursive: true })
  writeFileSync(settings, JSON.stringify(original, null, 2))
})

afterAll(async () => {
  await run("daemon", "stop")
  await Bun.sleep(400)
  await removeWhenFree(tmp)
}, 30000)

test("install adds arco's hooks next to the user's own, once", async () => {
  expect((await run("hooks", "status")).out.files[0]).toMatchObject({
    account: "claude:default",
    installed: [],
    others: 2,
  })
  const r = await run("hooks", "install")
  expect(r.code).toBe(0)
  expect(r.out.files[0].installed.sort()).toEqual([
    "Notification",
    "SessionEnd",
    "SessionStart",
    "Stop",
    "UserPromptSubmit",
  ])
  expect(r.out.files[0].backup).toBe(`${settings}.arco-backup`)
  expect(JSON.parse(readFileSync(`${settings}.arco-backup`, "utf8"))).toEqual(original)

  const s = read()
  expect(s.model).toBe("opus")
  expect(s.permissions).toEqual(original.permissions)
  expect(s.hooks.PreToolUse).toEqual(original.hooks.PreToolUse)
  expect(s.hooks.Stop[0]).toEqual(original.hooks.Stop[0])
  expect(s.hooks.Stop[1].hooks[0].command).toMatch(/ hook claude Stop --external$/)

  await run("hooks", "install")
  expect(read().hooks.Stop.length).toBe(2)
  expect((await run("hooks", "status")).out.files[0]).toMatchObject({ stale: [], others: 2 })
})

test.skipIf(win && !Bun.which("bash"))("the installed command runs silently and never fails the agent", async () => {
  const command = read().hooks.Stop[1].hooks[0].command as string
  const shell = win ? "bash" : "/bin/sh"
  for (const sessionEnv of [{}, { ARCO_SESSION_ID: "abc123" }]) {
    const p = Bun.spawn([shell, "-c", command], {
      env: { ...env, ...sessionEnv },
      stdin: new Blob([JSON.stringify({ session_id: "outside-1", cwd: tmp, hook_event_name: "Stop" })]),
      stdout: "pipe",
      stderr: "pipe",
    })
    const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited])
    expect(code).toBe(0)
    expect(out).toBe("")
  }
})

test("uninstall removes only arco's entries", async () => {
  const r = await run("hooks", "uninstall")
  expect(r.out.files[0].installed).toEqual([])
  expect(read()).toEqual(original)
})

test("a settings file that isn't valid JSON is left alone", async () => {
  writeFileSync(settings, "{ not json")
  const r = await run("hooks", "install")
  expect(r.code).toBe(1)
  expect(r.err.reason).toBe("invalid_settings")
  expect(readFileSync(settings, "utf8")).toBe("{ not json")
  expect(existsSync(`${settings}.arco-tmp`)).toBe(false)
})
