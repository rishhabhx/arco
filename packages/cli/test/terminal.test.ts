/**
 * The daemon as the session's terminal, end to end: a real daemon runs a shell session, and a
 * program in it asks for the terminal's colours the way Codex does (terminal-probe.ts).
 * Isolated by ARCO_HOME and ARCO_SOCKET, so it never touches a real arco install.
 */
import { afterAll, beforeAll, expect, test } from "bun:test"
import path from "node:path"
import os from "node:os"
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs"
import { removeWhenFree } from "../../core/test/support/cleanup.ts"

const MAIN = path.resolve(import.meta.dir, "../src/main.ts")
const PROBE = path.join(import.meta.dir, "terminal-probe.ts")
const tmp = mkdtempSync(path.join(os.tmpdir(), "arco-term-"))
const home = path.join(tmp, "home")
const repo = path.join(tmp, "demo")
const socket = process.platform === "win32" ? `\\\\.\\pipe\\arco-term-${process.pid}` : path.join(tmp, "arcod.sock")
const env = {
  ...process.env,
  ARCO_HOME: home,
  // Skills of the machine's own stay out of it (Claude launches link them).
  ARCO_AGENTS_DIR: path.join(home, "agents"),
  ARCO_GEMINI_HOME: path.join(tmp, "gemini"),
  ARCO_SOCKET: socket,
  ARCO_SELF: JSON.stringify([process.execPath, MAIN]),
  CLAUDE_CONFIG_DIR: path.join(tmp, "claude"),
  CODEX_HOME: path.join(tmp, "codex"),
  XDG_DATA_HOME: path.join(tmp, "xdg"),
}

async function arco(...args: string[]): Promise<any> {
  const p = Bun.spawn([process.execPath, MAIN, ...args, "--json"], { env, cwd: repo, stdout: "pipe", stderr: "pipe" })
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  if (code !== 0) throw new Error(`arco ${args.join(" ")} exited ${code}: ${err}`)
  return out.trim() ? JSON.parse(out) : null
}

async function waitFor<T>(fn: () => Promise<T | undefined | false>, ms = 15000): Promise<T> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const v = await fn()
    if (v) return v
    await Bun.sleep(150)
  }
  throw new Error("timed out")
}

let client: any
let sessionId = ""
let backend = ""

const screen = async (): Promise<string> => (await client.request("session.screen", { id: sessionId })).text
const PROBE_LINE = /probe fg=\S+ bg=\S+ c1=\S+ extra=\d+/g

/** Run the probe in the session's shell and return the line it printed. */
async function probe(): Promise<string> {
  const before = (await screen()).match(PROBE_LINE)?.length ?? 0
  const q = (s: string) => `'${s}'`
  await arco("send", sessionId, `${process.platform === "win32" ? "& " : ""}${q(process.execPath)} ${q(PROBE)}`)
  const lines = await waitFor(async () => {
    const found = (await screen()).match(PROBE_LINE) ?? []
    return found.length > before && found
  }, 20000)
  return lines[lines.length - 1]!
}

beforeAll(async () => {
  mkdirSync(repo, { recursive: true })
  Bun.spawnSync(["git", "init", "-b", "main"], { cwd: repo })
  const { session } = await arco("new", "--agent", "shell", "--title", "terminal probe")
  sessionId = session.id
  const { ArcoClient } = await import("@arco/core")
  Object.assign(process.env, { ARCO_HOME: home, ARCO_SOCKET: socket })
  client = await ArcoClient.connect({ autostart: false })
  backend = (await client.request("daemon.info")).pty
  const promptRe = process.platform === "win32" ? /PS [A-Z]:\\.*>/ : /[$#] ?$/m
  await waitFor(async () => promptRe.test(await screen()), 20000)
}, 45000)

afterAll(async () => {
  client?.close()
  try {
    await arco("daemon", "stop")
  } catch {}
  await Bun.sleep(500)
  await removeWhenFree(tmp)
}, 30000)

test("sessions run on a terminal the daemon can answer for", () => {
  // On Windows that is Microsoft's ConPTY, which bun install fetches (scripts/fetch-conpty.ts).
  expect(backend).toBe(process.platform === "win32" ? "conpty" : "posix")
})

test("with no colours known, a colour query gets no answer and nothing stray", async () => {
  expect(await probe()).toBe("probe fg=none bg=none c1=none extra=0")
}, 30000)

test("reported colours are kept and answer the session's colour queries, exactly once", async () => {
  await expect(client.request("colors.set", {})).rejects.toMatchObject({ reason: "invalid_arguments" })
  await client.request("colors.set", { background: "rgb:1010/2020/3030", palette: [null, "#aa0000"] })
  await client.request("colors.set", { foreground: "#ccc" })
  expect((await client.request("daemon.info")).colorsKnown).toBe(true)
  const saved = JSON.parse(readFileSync(path.join(home, "colors.json"), "utf8"))
  expect(saved).toMatchObject({ foreground: "#cccccc", background: "#102030", palette: [null, "#aa0000"] })
  expect(await probe()).toBe("probe fg=#cccccc bg=#102030 c1=#aa0000 extra=0")
}, 30000)

test("the shell still takes typing after the queries", async () => {
  await arco(
    "send",
    sessionId,
    "echo still-$(21*2)".replace("$(21*2)", process.platform === "win32" ? "$(21*2)" : "$((21*2))"),
  )
  await waitFor(async () => (await screen()).includes("still-42"))
}, 20000)
