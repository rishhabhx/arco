/**
 * An agent hook never holds its agent up: a daemon that takes the connection and never answers, or
 * input that never ends, still lets `arco hook` return quietly within a few seconds.
 */
import { afterAll, expect, test } from "bun:test"
import path from "node:path"
import os from "node:os"
import net from "node:net"
import { mkdtempSync, realpathSync } from "node:fs"
import { removeWhenFree } from "../../core/test/support/cleanup.ts"

const MAIN = path.resolve(import.meta.dir, "../src/main.ts")
const tmp = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "arco-hook-timeout-")))
const sock =
  process.platform === "win32" ? `\\\\.\\pipe\\arco-hook-timeout-${process.pid}` : path.join(tmp, "arcod.sock")
const env = {
  ...process.env,
  ARCO_HOME: path.join(tmp, "home"),
  // Skills of the machine's own stay out of it (Claude launches link them).
  ARCO_AGENTS_DIR: path.join(tmp, "agents"),
  ARCO_GEMINI_HOME: path.join(tmp, "gemini"),
  ARCO_SOCKET: sock,
  ARCO_SELF: JSON.stringify([process.execPath, MAIN]),
}
delete (env as Record<string, unknown>).ARCO_SESSION_ID

// Takes every connection, reads what it's sent, and never replies.
const held: net.Socket[] = []
const server = net.createServer((s) => {
  held.push(s)
  s.on("data", () => {})
  s.on("error", () => {})
})
await new Promise<void>((resolve) => server.listen(sock, resolve))

afterAll(async () => {
  for (const s of held) s.destroy()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await removeWhenFree(tmp)
})

async function hook(stdin: string | null) {
  const started = Date.now()
  const p = Bun.spawn([process.execPath, MAIN, "hook", "claude", "Stop", "--external"], {
    env,
    cwd: tmp,
    stdin: stdin === null ? "pipe" : new Blob([stdin]),
    stdout: "pipe",
    stderr: "pipe",
  })
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  return { out, err, code, ms: Date.now() - started }
}

test("a daemon that never answers doesn't hold the hook", async () => {
  const r = await hook(JSON.stringify({ session_id: "11111111-1111-4111-8111-111111111111" }))
  expect(r.code).toBe(0)
  expect(r.out).toBe("")
  expect(r.err).toBe("")
  expect(r.ms).toBeLessThan(12_000)
  expect(held.length).toBeGreaterThan(0)
}, 20_000)

test("input that never ends doesn't hold the hook", async () => {
  const r = await hook(null)
  expect(r.code).toBe(0)
  expect(r.out).toBe("")
  expect(r.ms).toBeLessThan(12_000)
}, 20_000)
