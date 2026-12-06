/**
 * An agent-ready repository: arco init's layout, the readiness checks, and what each agent gets in
 * arco's sessions that it doesn't read itself (Claude Code the project's skills through --add-dir,
 * Codex and OpenCode the servers in .mcp.json). The agents are stand-ins that record how they started.
 */
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test"
import path from "node:path"
import os from "node:os"
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { removeWhenFree } from "../../core/test/support/cleanup.ts"
import { envWithBin } from "./env.ts"

const MAIN = path.resolve(import.meta.dir, "../src/main.ts")
const tmp = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "arco-setup-")))
const win = process.platform === "win32"
const app = path.join(tmp, "app")
const legacy = path.join(tmp, "legacy")
const fakeBin = path.join(tmp, "bin")
const launches = path.join(tmp, "launches.jsonl")

const env: Record<string, string> = {
  ...envWithBin(fakeBin),
  ARCO_HOME: path.join(tmp, "home"),
  ARCO_SOCKET: win ? `\\\\.\\pipe\\arco-setup-${process.pid}` : path.join(tmp, "s.sock"),
  ARCO_SELF: JSON.stringify([process.execPath, MAIN]),
  ARCO_WATCH: "0",
  ARCO_AGENTS_DIR: path.join(tmp, "agents"),
  ARCO_GEMINI_HOME: path.join(tmp, "gemini"),
  CLAUDE_CONFIG_DIR: path.join(tmp, "claude"),
  CODEX_HOME: path.join(tmp, "codex"),
  GROK_HOME: path.join(tmp, "grok"),
  XDG_STATE_HOME: "",
  FAKE_LAUNCH_LOG: launches,
  ARCO_FRESH_PATH: "0",
}
delete env.ARCO_SESSION_ID

async function run(args: string[], cwd = app) {
  const p = Bun.spawn([process.execPath, MAIN, ...args, "--json"], {
    env,
    cwd,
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
async function arco(args: string[], cwd = app) {
  const r = await run(args, cwd)
  if (r.code !== 0) throw new Error(`arco ${args.join(" ")} exited ${r.code}: ${JSON.stringify(r.err)}`)
  return r.out
}
function git(cwd: string, ...args: string[]) {
  const r = Bun.spawnSync(["git", "-c", "user.email=t@e", "-c", "user.name=t", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  })
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`)
  return r.stdout.toString().trim()
}
async function launched(session: string) {
  for (let i = 0; i < 150; i++) {
    if (existsSync(launches)) {
      const l = readFileSync(launches, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((x) => JSON.parse(x))
        .find((x) => x.session === session)
      if (l) return l
    }
    await Bun.sleep(200)
  }
  throw new Error(`${session} never started`)
}
const read = (f: string) => readFileSync(path.join(app, f), "utf8")

beforeAll(() => {
  mkdirSync(path.join(app, "src"), { recursive: true })
  mkdirSync(path.join(app, "docs"), { recursive: true })
  writeFileSync(
    path.join(app, "package.json"),
    JSON.stringify({
      name: "app",
      description: "An app that does things.",
      scripts: { dev: "vite", test: "vitest", build: "vite build" },
      dependencies: { react: "19" },
    }),
  )
  writeFileSync(path.join(app, "bun.lock"), "{}")
  writeFileSync(path.join(app, ".gitignore"), "node_modules\n")
  git(app, "init", "-q", "-b", "main")
  git(app, "add", "-A")
  git(app, "commit", "-q", "-m", "init")
  mkdirSync(legacy, { recursive: true })
  writeFileSync(path.join(legacy, "CLAUDE.md"), "# Legacy\nRun make.\n")
  git(legacy, "init", "-q", "-b", "main")
  git(legacy, "add", "-A")
  git(legacy, "commit", "-q", "-m", "init")
  // Agents: stand-ins that record how they were started.
  mkdirSync(fakeBin, { recursive: true })
  mkdirSync(path.join(tmp, "claude"), { recursive: true })
  for (const agent of ["claude", "codex", "opencode"]) {
    const script = path.join(fakeBin, `fake-launch-${agent}.cjs`)
    copyFileSync(path.join(import.meta.dir, "fakes", "fake-launch.cjs"), script)
    if (win)
      writeFileSync(path.join(fakeBin, `${agent}.cmd`), `@ECHO off\r\nnode "%dp0%\\fake-launch-${agent}.cjs" %*\r\n`)
    else {
      writeFileSync(path.join(fakeBin, agent), `#!/bin/sh\nexec node "${script}" "$@"\n`)
      chmodSync(path.join(fakeBin, agent), 0o755)
    }
  }
})

afterAll(async () => {
  await run(["daemon", "stop"])
  await Bun.sleep(400)
  await removeWhenFree(tmp)
}, 30000)

setDefaultTimeout(60_000)

test("arco init lays the repository out for agents, from what it can tell, and replaces nothing", async () => {
  const r = await arco(["init"])
  expect(r.created).toEqual([
    "AGENTS.md",
    "CLAUDE.md",
    ".agents/skills/",
    "arco.toml",
    ".gitignore (.claude/settings.local.json, CLAUDE.local.md)",
  ])
  const agents = read("AGENTS.md")
  expect(agents).toContain("# app")
  expect(agents).toContain("An app that does things.")
  expect(agents).toContain("- Install: `bun install`")
  expect(agents).toContain("- Test: `bun run test`")
  expect(agents).toContain("- `src/`")
  expect(read("CLAUDE.md")).toBe("@AGENTS.md\n")
  expect(read("arco.toml")).toContain('setup = "bun install"')
  expect(read(".gitignore")).toBe(
    "node_modules\n\n# Personal agent settings\n.claude/settings.local.json\nCLAUDE.local.md\n",
  )

  writeFileSync(path.join(app, "AGENTS.md"), "# app\nMy own words.\n")
  const again = await arco(["init"])
  expect(again.created).toEqual([])
  expect(again.kept).toEqual(["AGENTS.md", "CLAUDE.md", ".agents/skills/", "arco.toml"])
  expect(read("AGENTS.md")).toBe("# app\nMy own words.\n")
})

test("a repository with only CLAUDE.md keeps it, and hears why AGENTS.md would help", async () => {
  // An empty .agents/skills (one git wouldn't keep) still gets its .gitkeep.
  mkdirSync(path.join(legacy, ".agents", "skills"), { recursive: true })
  const r = await arco(["init"], legacy)
  expect(r.kept).toContain("CLAUDE.md")
  expect(r.created).not.toContain("AGENTS.md")
  expect(existsSync(path.join(legacy, "AGENTS.md"))).toBe(false)
  expect(r.notes.join(" ")).toContain("Moving them to AGENTS.md")
  expect(r.created).toContain(".agents/skills/")
  expect(existsSync(path.join(legacy, ".agents", "skills", ".gitkeep"))).toBe(true)
  expect(r.notes.join(" ")).toContain("a link in .claude/skills for Claude Code")
})

test("doctor says what agents find here: instructions, uncommitted skills, a broken .mcp.json", async () => {
  mkdirSync(path.join(app, ".agents", "skills", "house-style"), { recursive: true })
  writeFileSync(
    path.join(app, ".agents", "skills", "house-style", "SKILL.md"),
    "---\nname: house-style\ndescription: How code is written here.\n---\nUse tabs.\n",
  )
  writeFileSync(path.join(app, ".mcp.json"), "{ not json")
  const d = (await run(["doctor"])).out
  const by = (id: string) => d.checks.find((c: any) => c.id === id)
  expect(by("agents-md")).toMatchObject({ status: "ok" })
  expect(by("project-skills")).toMatchObject({ status: "info", fix: "git add .agents/skills skills-lock.json" })
  expect(by("project-skills").detail).toContain("house-style not committed")
  expect(by("mcp-json")).toMatchObject({ status: "warn" })
  expect(by("skill-links")).toMatchObject({ status: "info", fix: "arco skills restore" })

  // A copy of the skill where Claude's link belongs, as git on Windows commits a junction: doctor
  // says so, and restore makes it the link again.
  const claudeLink = path.join(app, ".claude", "skills", "house-style")
  cpSync(path.join(app, ".agents", "skills", "house-style"), claudeLink, { recursive: true })
  expect((await run(["doctor"])).out.checks.find((c: any) => c.id === "skill-links")).toMatchObject({
    status: "warn",
    fix: "arco skills restore",
  })
  const restored = await arco(["skills", "restore"])
  expect(restored.links.changes).toEqual([{ name: "house-style", what: "copy", detail: null }])
  expect(lstatSync(claudeLink).isSymbolicLink()).toBe(true)
  expect((await run(["doctor"])).out.checks.find((c: any) => c.id === "skill-links").status).not.toBe("warn")
  const links = await arco(["skills", "links"])
  expect(links).toMatchObject({
    kind: win ? expect.any(String) : "symlink",
    opened: false,
    project: { root: realpathSync(app), changes: [] },
  })
  // The next test needs a checkout without a working link.
  unlinkSync(claudeLink)

  writeFileSync(path.join(app, "CLAUDE.md"), "# My notes\n")
  expect((await run(["doctor"])).out.checks.find((c: any) => c.id === "claude-md")).toMatchObject({ status: "warn" })
  writeFileSync(path.join(app, "CLAUDE.md"), "@AGENTS.md\n")
})

test("in arco's sessions Claude gets the project's skills, Codex and OpenCode its MCP servers", async () => {
  writeFileSync(
    path.join(app, ".mcp.json"),
    JSON.stringify({
      mcpServers: {
        playwright: { command: "npx", args: ["-y", "@playwright/mcp@latest"] },
        docs: { type: "http", url: "https://docs.example.com/mcp" },
        // biome-ignore lint/suspicious/noTemplateCurlyInString: a server whose settings name a variable, unexpanded
        secret: { type: "http", url: "https://api.example.com/mcp", headers: { Authorization: "Bearer ${API_TOKEN}" } },
      },
    }),
  )
  git(app, "add", "-A")
  git(app, "commit", "-q", "-m", "agent setup")

  // A worktree has the committed skill but no link to it for Claude: it comes as an added folder.
  const s = (await arco(["new", "--agent", "claude", "--title", "claude here", "look around"])).session
  const l = await launched(s.id)
  const i = l.args.indexOf("--add-dir")
  expect(i).toBeGreaterThan(-1)
  expect(l.args[i + 2]).toBe("--settings")
  const view = l.args[i + 1]
  const link = path.join(view, ".claude", "skills", "house-style")
  expect(lstatSync(link).isSymbolicLink()).toBe(true)
  expect(realpathSync(link)).toBe(realpathSync(path.join(s.worktreePath, ".agents", "skills", "house-style")))
  await arco(["stop", s.id])

  const cx = (await arco(["new", "--agent", "codex", "--title", "codex here", "look around"])).session
  const ca = (await launched(cx.id)).args as string[]
  expect(ca).toEqual(
    expect.arrayContaining([
      "-c",
      'mcp_servers.playwright.command="npx"',
      "-c",
      'mcp_servers.playwright.args=["-y","@playwright/mcp@latest"]',
      "-c",
      'mcp_servers.docs.url="https://docs.example.com/mcp"',
    ]),
  )
  // A server whose settings carry a ${...} secret isn't put on a command line.
  expect(ca.some((a) => a.includes("mcp_servers.secret"))).toBe(false)
  await arco(["stop", cx.id])

  const oc = (await arco(["new", "--agent", "opencode", "--title", "opencode here", "look around"])).session
  const cfg = JSON.parse((await launched(oc.id)).env.OPENCODE_CONFIG_CONTENT)
  expect(cfg.mcp.playwright).toEqual({ type: "local", command: ["npx", "-y", "@playwright/mcp@latest"], enabled: true })
  expect(cfg.mcp.docs).toEqual({ type: "remote", url: "https://docs.example.com/mcp", enabled: true })
  expect(cfg.mcp.secret).toBeUndefined()
  await arco(["stop", oc.id])
})

test("arco init --write starts an agent to fill in AGENTS.md", async () => {
  const r = await arco(["init", "--write", "--agent", "claude"])
  expect(r.session).toMatchObject({ agent: "claude", title: "write AGENTS.md" })
  const l = await launched(r.session.id)
  expect(l.args[l.args.length - 1]).toContain("Write this repository's AGENTS.md")
  await arco(["stop", r.session.id])
})
