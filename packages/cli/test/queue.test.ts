/**
 * Per-account queue: with a limit of one agent at work per account, a second session waits as
 * "queued" and starts when the first one's slot frees up. A stand-in "claude" on PATH plays the
 * agent, so no real agent runs and no tokens are spent.
 */
import { afterAll, beforeAll, expect, test } from "bun:test"
import path from "node:path"
import os from "node:os"
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { removeWhenFree } from "../../core/test/support/cleanup.ts"
import { envWithBin } from "./env.ts"

const MAIN = path.resolve(import.meta.dir, "../src/main.ts")
const tmp = mkdtempSync(path.join(os.tmpdir(), "arco-queue-"))
const repo = path.join(tmp, "proj")
const home = path.join(tmp, "home")
const fakeBin = path.join(tmp, "bin")
const win = process.platform === "win32"
const hasNode = Boolean(Bun.which("node"))

const env = {
  ...envWithBin(fakeBin),
  ARCO_HOME: home,
  // Skills of the machine's own stay out of it (Claude launches link them).
  ARCO_AGENTS_DIR: path.join(home, "agents"),
  ARCO_GEMINI_HOME: path.join(tmp, "gemini"),
  ARCO_SOCKET: win ? `\\\\.\\pipe\\arco-queue-${process.pid}` : path.join(tmp, "s.sock"),
  ARCO_SELF: JSON.stringify([process.execPath, MAIN]),
  ARCO_WATCH: "0",
  CLAUDE_CONFIG_DIR: path.join(tmp, "claude"),
}

async function arco(...args: string[]) {
  const p = Bun.spawn([process.execPath, MAIN, ...args, "--json"], { env, cwd: repo, stdout: "pipe", stderr: "pipe" })
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  if (code !== 0) throw new Error(`arco ${args.join(" ")} exited ${code}: ${err}`)
  return out.trim() ? JSON.parse(out) : null
}

const statusOf = async (id: string) => ((await arco("ls")).sessions as any[]).find((s) => s.id === id)?.status

async function waitFor(fn: () => Promise<boolean>, ms = 15000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await fn()) return
    await Bun.sleep(200)
  }
  throw new Error("timed out")
}

beforeAll(() => {
  mkdirSync(repo, { recursive: true })
  const git = (...a: string[]) => Bun.spawnSync(["git", ...a], { cwd: repo })
  git("init", "-q", "-b", "main")
  writeFileSync(path.join(repo, "a.txt"), "a\n")
  git("add", "-A")
  git("-c", "user.email=t@e", "-c", "user.name=t", "commit", "-qm", "init")

  // A stand-in agent that prints and stays up until stopped.
  mkdirSync(fakeBin, { recursive: true })
  const script = `process.stdout.write("fake agent ready\\r\\n"); setInterval(() => {}, 1000)\n`
  writeFileSync(path.join(fakeBin, "fake-agent.js"), script)
  if (win) writeFileSync(path.join(fakeBin, "claude.cmd"), `@ECHO off\r\nnode "%dp0%\\fake-agent.js" %*\r\n`)
  else {
    writeFileSync(path.join(fakeBin, "claude"), `#!/bin/sh\necho "fake agent ready"\nexec sleep 600\n`)
    chmodSync(path.join(fakeBin, "claude"), 0o755)
  }
  mkdirSync(home, { recursive: true })
  writeFileSync(path.join(home, "config.toml"), `[queue]\nperAccount = 1\n`)
})

afterAll(async () => {
  try {
    await arco("daemon", "stop")
  } catch {}
  await Bun.sleep(400)
  await removeWhenFree(tmp)
}, 30000)

test.skipIf(win && !hasNode)(
  "a second agent on the same account waits for a free slot",
  async () => {
    const a = (await arco("new", "first task", "--title", "first")).session
    expect(a.status).toBe("starting")
    const b = (await arco("new", "second task", "--title", "second")).session
    expect(b.status).toBe("queued")
    // Another account is not affected by claude:default's limit.
    const other = (await arco("account", "add", "claude", "work")).account
    const c = (await arco("new", "third task", "--title", "third", "--account", other.id)).session
    expect(c.status).toBe("starting")

    // Still queued while the first holds the slot.
    await Bun.sleep(800)
    expect(await statusOf(b.id)).toBe("queued")

    await arco("stop", a.id)
    await waitFor(async () => (await statusOf(b.id)) === "starting")
    const events: any[] = await arco("ls").then(async () => {
      const { ArcoClient } = await import("@arco/core")
      Object.assign(process.env, { ARCO_HOME: env.ARCO_HOME, ARCO_SOCKET: env.ARCO_SOCKET })
      const cl = await ArcoClient.connect({ autostart: false })
      const ev = await cl.request("session.events", { id: b.id })
      cl.close()
      return ev
    })
    expect(events.map((e) => e.type)).toEqual(expect.arrayContaining(["queued", "started"]))
  },
  45000,
)

test.skipIf(win && !hasNode)(
  "a queued session can be stopped and started later",
  async () => {
    const d = (await arco("new", "fourth task", "--title", "fourth")).session
    expect(d.status).toBe("queued")
    await arco("stop", d.id)
    expect(await statusOf(d.id)).toBe("stopped")
    // Resuming re-queues it while the slot is still taken...
    await arco("resume", d.id)
    expect(await statusOf(d.id)).toBe("queued")
    // ...and it starts once the slot frees.
    const running = ((await arco("ls")).sessions as any[]).find((s) => s.title === "second")
    await arco("stop", running.id)
    await waitFor(async () => (await statusOf(d.id)) === "starting")
  },
  45000,
)
