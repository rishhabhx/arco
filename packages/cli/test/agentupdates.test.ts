/**
 * Whether installed agents are up to date, and who may update them: judged from where the command
 * leads. A stand-in Claude Code on PATH (version 0.0.0) and a local registry that says 9.9.9.
 */
import { afterAll, beforeAll, expect, test } from "bun:test"
import path from "node:path"
import os from "node:os"
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync } from "node:fs"
import { writeFileSync } from "node:fs"
import { ownerOf, parseVersion, updateCommand } from "../../core/src/agentupdates.ts"
import { removeWhenFree } from "../../core/test/support/cleanup.ts"
import { envWithBin } from "./env.ts"

test("versions, as agents print them", () => {
  expect(parseVersion("2.1.31 (Claude Code)")).toBe("2.1.31")
  expect(parseVersion("codex-cli 0.174.0")).toBe("0.174.0")
  expect(parseVersion("1.0.0-beta.3")).toBe("1.0.0-beta.3")
  expect(parseVersion("no version here")).toBeNull()
})

test("who owns an install, from where its command leads", () => {
  const pkg = "@anthropic-ai/claude-code"
  expect(
    ownerOf(
      [
        "C:\\Users\\me\\AppData\\Roaming\\npm\\claude.cmd",
        "C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js",
      ],
      pkg,
    ),
  ).toBe("npm")
  expect(ownerOf(["/usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js"], pkg)).toBe("npm")
  expect(ownerOf(["/home/me/.bun/install/global/node_modules/@anthropic-ai/claude-code/cli.js"], pkg)).toBe("bun")
  expect(ownerOf(["/home/me/.local/share/pnpm/global/5/node_modules/@anthropic-ai/claude-code/cli.js"], pkg)).toBe(
    "pnpm",
  )
  // A native installer, Homebrew or Nix: not a package manager arco may run.
  expect(ownerOf(["/home/me/.local/share/claude/versions/2.1.31"], pkg)).toBe("manual")
  expect(ownerOf(["/opt/homebrew/Cellar/claude-code/2.1.31/bin/claude"], pkg)).toBe("manual")
  expect(ownerOf(["/nix/store/abc-claude-code/lib/node_modules/@anthropic-ai/claude-code/cli.js"], pkg)).toBe("manual")
  // Another package's node_modules isn't this one.
  expect(ownerOf(["/usr/local/lib/node_modules/@openai/codex/bin/codex.js"], pkg)).toBe("manual")
  expect(updateCommand("npm", pkg)).toEqual(["npm", "install", "--global", `${pkg}@latest`])
  expect(updateCommand("manual", pkg)).toBeNull()
})

const MAIN = path.resolve(import.meta.dir, "../src/main.ts")
const tmp = mkdtempSync(path.join(os.tmpdir(), "arco-agentup-"))
const fakeBin = path.join(tmp, "bin")
const win = process.platform === "win32"
const canRun = Boolean(Bun.which("node"))
const registry = Bun.serve({
  port: 0,
  fetch: (req) =>
    decodeURIComponent(new URL(req.url).pathname) === "/@anthropic-ai/claude-code/latest"
      ? Response.json({ version: "9.9.9" })
      : new Response("not found", { status: 404 }),
})
const env = {
  ...envWithBin(fakeBin),
  ARCO_HOME: path.join(tmp, "home"),
  NPM_CONFIG_REGISTRY: `http://localhost:${registry.port}`,
  npm_config_registry: `http://localhost:${registry.port}`,
}

async function arco(...args: string[]) {
  const p = Bun.spawn([process.execPath, MAIN, ...args, "--json"], { env, stdout: "pipe", stderr: "pipe" })
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  return { code, out: out.trim() ? JSON.parse(out) : null, err }
}

beforeAll(() => {
  mkdirSync(fakeBin, { recursive: true })
  copyFileSync(path.join(import.meta.dir, "fakes", "fake-claude.cjs"), path.join(fakeBin, "fake-claude.cjs"))
  if (win) writeFileSync(path.join(fakeBin, "claude.cmd"), `@ECHO off\r\nnode "%dp0%\\fake-claude.cjs" %*\r\n`)
  else {
    writeFileSync(
      path.join(fakeBin, "claude"),
      `#!/bin/sh\nexec node "${path.join(fakeBin, "fake-claude.cjs")}" "$@"\n`,
    )
    chmodSync(path.join(fakeBin, "claude"), 0o755)
  }
})

afterAll(async () => {
  registry.stop(true)
  await removeWhenFree(tmp)
})

test.skipIf(!canRun)(
  "an outdated agent is said, and one no package manager owns is left to the user",
  async () => {
    const r = await arco("agents")
    const claude = r.out.agents.find((a: any) => a.agent === "claude")
    expect(claude).toMatchObject({
      installed: "0.0.0",
      latest: "9.9.9",
      outdated: true,
      owner: "manual",
      update: "claude update",
    })
    const up = await arco("agents", "update", "claude")
    expect(up.code).toBe(1)
    expect(up.err).toContain("not_owned")
    expect(up.err).toContain("claude update")
  },
  60000,
)
