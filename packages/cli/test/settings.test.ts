/**
 * Task types and profiles: which agent, model and effort each kind of work (and review) gets,
 * saved in config.toml without disturbing the rest of the file, checked against what each agent
 * accepts (a refused choice is a usage error, exit 2), and applied when a session starts. The
 * display setting (plain or Nerd Font icons) has its own table in the same file.
 */
import { afterAll, expect, test } from "bun:test"
import path from "node:path"
import os from "node:os"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { removeWhenFree } from "../../core/test/support/cleanup.ts"
import { adapterFor } from "../../core/src/adapters.ts"
import { saveDisplay } from "../../core/src/config.ts"

const MAIN = path.resolve(import.meta.dir, "../src/main.ts")
const tmp = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "arco-settings-")))
const home = path.join(tmp, "home")
const env = {
  ...process.env,
  ARCO_HOME: home,
  // Skills of the machine's own stay out of it (Claude launches link them).
  ARCO_AGENTS_DIR: path.join(home, "agents"),
  ARCO_GEMINI_HOME: path.join(tmp, "gemini"),
  ARCO_SOCKET: process.platform === "win32" ? `\\\\.\\pipe\\arco-settings-${process.pid}` : path.join(tmp, "s.sock"),
  ARCO_SELF: JSON.stringify([process.execPath, MAIN]),
  ARCO_WATCH: "0",
}

async function run(...args: string[]): Promise<{ code: number; json: any; err: any }> {
  const p = Bun.spawn([process.execPath, MAIN, ...args, "--json"], {
    env,
    cwd: tmp,
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  })
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  return { code, json: out.trim() ? JSON.parse(out) : null, err: err.trim() ? JSON.parse(err) : null }
}
async function arco(...args: string[]) {
  const r = await run(...args)
  if (r.code !== 0) throw new Error(`arco ${args.join(" ")} exited ${r.code}: ${JSON.stringify(r.err)}`)
  return r.json
}

afterAll(async () => {
  await run("daemon", "stop")
  await removeWhenFree(tmp)
}, 30000)

test("profiles start empty (each agent's own defaults) and need no daemon", async () => {
  const { settings } = await arco("settings")
  expect(settings.defaultType).toBe("general")
  expect(settings.profiles.ui).toEqual({ agent: null, account: null, model: null, effort: null })
  expect(settings.profiles.review.agent).toBe(null)
  const status = await arco("daemon", "status")
  expect(status.running).toBe(false)
})

test("a profile is saved in config.toml and the rest of the file is kept", async () => {
  mkdirSync(home, { recursive: true })
  writeFileSync(
    path.join(home, "config.toml"),
    '# my settings\n[watch]\nwindowHours = 6 # a day is too much\n\n[profiles.ui]\nagent = "codex"\n',
  )
  const { settings } = await arco("settings", "set", "ui", "--agent", "claude", "--model", "opus", "--effort", "high")
  expect(settings.profiles.ui).toEqual({ agent: "claude", account: null, model: "opus", effort: "high" })
  await arco("settings", "set", "review", "--agent", "codex", "--effort", "xhigh")
  await arco("settings", "default", "bugfix")
  const text = readFileSync(path.join(home, "config.toml"), "utf8")
  expect(text).toContain("# my settings\n[watch]\nwindowHours = 6 # a day is too much")
  expect(text.match(/\[profiles\.ui\]/g)?.length).toBe(1)
  expect(text.match(/written by arco/g)?.length).toBe(1) // three saves, one note
  const again = (await arco("settings")).settings
  expect(again.defaultType).toBe("bugfix")
  expect(again.profiles.ui).toEqual({ agent: "claude", account: null, model: "opus", effort: "high" })
  expect(again.profiles.review).toEqual({ agent: "codex", account: null, model: null, effort: "xhigh" })
})

test("choices an agent can't take are refused with the reason", async () => {
  const opencode = await run("settings", "set", "backend", "--agent", "opencode", "--effort", "high")
  expect(opencode.code).toBe(2)
  expect(opencode.err.reason).toBe("invalid_arguments")
  expect(opencode.err.message).toContain("provider/model#variant")
  const auto = await run("settings", "set", "review", "--agent", "auto", "--model", "opus")
  expect(auto.code).toBe(2)
  const level = await run("settings", "set", "tough", "--agent", "claude", "--effort", "ludicrous")
  expect(level.code).toBe(2)
  expect(level.err.message).toContain("takes effort")
  expect((await run("settings", "set", "nope", "--agent", "claude")).code).toBe(2)
  // Switching the agent drops the model and effort chosen for the previous one.
  const { settings } = await arco("settings", "set", "ui", "--agent", "codex")
  expect(settings.profiles.ui).toEqual({ agent: "codex", account: null, model: null, effort: null })
  // "default" clears a value.
  await arco("settings", "set", "ui", "--agent", "claude", "--model", "opus")
  expect((await arco("settings", "set", "ui", "--model", "default")).settings.profiles.ui.model).toBe(null)
})

test("a new session takes its type's profile; explicit choices win", async () => {
  await arco("settings", "set", "bugfix", "--agent", "shell")
  // The default type (bugfix, set above) applies when none is given.
  const plain = (await arco("new", "--no-worktree", "--title", "a typo")).session
  expect(plain.agent).toBe("shell")
  expect(plain.meta.taskType).toBe("bugfix")
  const ui = (await arco("new", "--type", "ui", "--agent", "shell", "--no-worktree", "--title", "explicit agent"))
    .session
  expect(ui.agent).toBe("shell")
  // The ui profile's model and effort were chosen for claude, so they don't follow another agent.
  expect(ui.meta.model).toBeUndefined()
  expect(ui.meta.effort).toBeUndefined()
  const bad = await run("new", "--type", "huge", "--no-worktree")
  expect(bad.code).toBe(2)
  expect(bad.err.reason).toBe("invalid_arguments")
})

test("effort reaches each agent's command line", () => {
  const ctx = {
    sessionId: "s1",
    sessionDir: tmp,
    cwd: tmp,
    prompt: null,
    resumeId: null,
    newAgentSessionId: null,
    account: null,
    selfArgv: ["arco"],
    model: "gpt-6-luna",
    effort: "high",
    repoPath: null,
  }
  expect(adapterFor("codex").launch(ctx).argv.join(" ")).toContain('-m gpt-6-luna -c model_reasoning_effort="high"')
  expect(
    adapterFor("claude")
      .launch({ ...ctx, model: "opus" })
      .argv.join(" "),
  ).toContain("--model opus --effort high")
  expect(
    adapterFor("codex")
      .launch({ ...ctx, effort: null })
      .argv.join(" "),
  ).not.toContain("model_reasoning_effort")
})

test("the display setting is written into its own table; the rest of config.toml stays as it was", () => {
  const file = path.join(tmp, "display", "config.toml")
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(
    file,
    '# mine\n[terminal]\nwindowsTarget = "window"\n\n[display]\nicons = "plain"\n\n[agents]\ndefault = "codex"\n',
  )
  saveDisplay({ icons: "nerd" }, file)
  expect(readFileSync(file, "utf8")).toBe(
    '# mine\n[terminal]\nwindowsTarget = "window"\n\n[agents]\ndefault = "codex"\n\n[display]\nicons = "nerd"\n',
  )
  const fresh = path.join(tmp, "display", "new", "config.toml")
  saveDisplay({ icons: "plain" }, fresh)
  expect(readFileSync(fresh, "utf8")).toBe('[display]\nicons = "plain"\n')
})
