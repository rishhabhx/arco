/**
 * Pipelines end to end: build → review → apply findings / merge, driven by a stand-in Claude Code
 * (fake-claude.cjs) that runs the real hooks, so status, turn ends and reviews flow exactly as with
 * the real agent, without spending tokens.
 */
import { afterAll, beforeAll, expect, test } from "bun:test"
import path from "node:path"
import os from "node:os"
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { removeWhenFree } from "./cleanup.ts"

const MAIN = path.resolve(import.meta.dir, "../src/main.ts")
const tmp = mkdtempSync(path.join(os.tmpdir(), "arco-pipe-"))
const repo = path.join(tmp, "proj")
const fakeBin = path.join(tmp, "bin")
const win = process.platform === "win32"
const canRun = Boolean(Bun.which("node")) && (!win || Boolean(Bun.which("bash")))

const env = {
  ...process.env,
  PATH: `${fakeBin}${path.delimiter}${process.env.PATH}`,
  ARCO_HOME: path.join(tmp, "home"),
  ARCO_GEMINI_HOME: path.join(tmp, "gemini"),
  ARCO_SOCKET: win ? `\\\\.\\pipe\\arco-pipe-${process.pid}` : path.join(tmp, "s.sock"),
  ARCO_SELF: JSON.stringify([process.execPath, MAIN]),
  ARCO_WATCH: "0",
  CLAUDE_CONFIG_DIR: path.join(tmp, "claude"),
}

async function run(...args: string[]) {
  const p = Bun.spawn([process.execPath, MAIN, ...args, "--json"], { env, cwd: repo, stdout: "pipe", stderr: "pipe" })
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  return { code, out: out.trim() ? JSON.parse(out) : null, err: err.trim() ? JSON.parse(err.trim().split("\n").pop()!) : null }
}
async function arco(...args: string[]) {
  const r = await run(...args)
  if (r.code !== 0) throw new Error(`arco ${args.join(" ")} exited ${r.code}: ${JSON.stringify(r.err)}`)
  return r.out
}
async function finished(id: string, ms = 60000) {
  const end = Date.now() + ms
  let run: any
  while (Date.now() < end) {
    run = (await arco("runs", id)).run
    if (run.status !== "running") return run
    await Bun.sleep(400)
  }
  throw new Error(`run ${id} still running: ${JSON.stringify(run.steps.map((s: any) => [s.id, s.status, s.note]))}`)
}
const git = (cwd: string, ...a: string[]) => Bun.spawnSync(["git", ...a], { cwd, stdout: "pipe" }).stdout.toString().trim()

beforeAll(() => {
  mkdirSync(repo, { recursive: true })
  git(repo, "init", "-q", "-b", "main")
  git(repo, "config", "user.email", "t@example.com")
  git(repo, "config", "user.name", "t")
  writeFileSync(path.join(repo, "a.txt"), "a\n")
  writeFileSync(
    path.join(repo, "arco.toml"),
    `[pipelines.ship]
description = "build, review, then fix or land"

[[pipelines.ship.steps]]
id = "build"
agent = "claude"
prompt = "{task}"

[[pipelines.ship.steps]]
id = "review"
review = "build"
agent = "claude"

[[pipelines.ship.steps]]
id = "fix"
apply = "review"
when = "changes_requested"

[[pipelines.ship.steps]]
id = "land"
merge = "build"
needs = ["fix"]
when = "approve"

[[pipelines.broken.steps]]
id = "review"
review = "nothing"
`,
  )
  git(repo, "add", "-A")
  git(repo, "commit", "-qm", "init")

  mkdirSync(fakeBin, { recursive: true })
  copyFileSync(path.join(import.meta.dir, "fake-claude.cjs"), path.join(fakeBin, "fake-claude.cjs"))
  if (win) writeFileSync(path.join(fakeBin, "claude.cmd"), `@ECHO off\r\nnode "%dp0%\\fake-claude.cjs" %*\r\n`)
  else {
    writeFileSync(path.join(fakeBin, "claude"), `#!/bin/sh\nexec node "${path.join(fakeBin, "fake-claude.cjs")}" "$@"\n`)
    chmodSync(path.join(fakeBin, "claude"), 0o755)
  }
})

afterAll(async () => {
  await run("daemon", "stop")
  await Bun.sleep(500)
  await removeWhenFree(tmp)
})

test.skipIf(!canRun)("pipelines are listed and checked before anything runs", async () => {
  const { pipelines } = await arco("pipelines")
  const names = pipelines.map((p: any) => p.name)
  expect(names).toEqual(expect.arrayContaining(["ship", "broken", "review", "compare"]))
  expect(pipelines.find((p: any) => p.name === "broken").error).toContain("nothing")
  const r = await run("run", "broken", "anything")
  expect(r.code).toBe(1)
  expect(r.err.reason).toBe("invalid_pipeline")
  expect((await arco("runs")).runs).toEqual([])
})

test.skipIf(!canRun)("doctor probes the real setup and fails on a broken pipeline", async () => {
  const r = await run("doctor")
  expect(r.code).toBe(1)
  const byId = Object.fromEntries(r.out.checks.map((c: any) => [c.id, c]))
  expect(byId.git.status).toBe("ok")
  expect(byId.pty.status).toBe("ok")
  if (byId["agent:claude"].status !== "ok") {
    // The daemon didn't find the stand-in: what this process finds on the same PATH says whether
    // the PATH reached the daemon or the lookup itself fails.
    const paths = Object.keys(env).filter((k) => k.toUpperCase() === "PATH")
    console.log(
      JSON.stringify({
        check: byId["agent:claude"],
        shim: existsSync(path.join(fakeBin, win ? "claude.cmd" : "claude")),
        which: Bun.which("claude", { PATH: env.PATH }),
        keys: paths.map((k) => [k, String((env as Record<string, unknown>)[k]).split(path.delimiter)[0]]),
        length: env.PATH.length,
      }),
    )
  }
  expect(byId["agent:claude"].status).toBe("ok")
  expect(byId["pipeline:broken"]).toMatchObject({ status: "fail" })
  expect(byId["pipeline:broken"].detail).toContain("nothing")
  expect(r.out.failed).toBe(1)
}, 60000)

test.skipIf(!canRun)("changes requested: findings go back to the author and nothing lands", async () => {
  const { run: started } = await arco("run", "ship", "write b.txt")
  expect(started.steps[0]).toMatchObject({ id: "build", status: "running" })
  const r = await finished(started.id)
  const st = Object.fromEntries(r.steps.map((s: any) => [s.id, s]))
  expect(r.status).toBe("done")
  expect(st.build.status).toBe("done")
  expect(Object.values(st.review.verdicts)).toEqual(["changes_requested"])
  expect(st.fix.status).toBe("done")
  expect(st.land).toMatchObject({ status: "skipped", note: "review verdict was changes_requested" })
  const author = (await arco("ls")).sessions.find((s: any) => s.id === st.build.sessions[0])
  expect(author.meta.pipeline).toEqual({ run: r.id, step: "build" })
  expect(existsSync(path.join(author.worktreePath, "b.txt"))).toBe(true)
  expect(existsSync(path.join(author.worktreePath, "fixed.txt"))).toBe(true)
  expect(author.done).toBe(false)
  expect(existsSync(path.join(repo, "b.txt"))).toBe(false)
}, 90000)

test.skipIf(!canRun)("approved: the fix is skipped and the work lands on main", async () => {
  const { run: started } = await arco("run", "ship", "write c.txt [approve]")
  const r = await finished(started.id)
  const st = Object.fromEntries(r.steps.map((s: any) => [s.id, s]))
  expect(r.status).toBe("done")
  expect(st.fix).toMatchObject({ status: "skipped", note: "review verdict was approve" })
  expect(st.land.status).toBe("done")
  expect(readFileSync(path.join(repo, "c.txt"), "utf8").trim()).toBe("c.txt")
  expect(git(repo, "status", "--porcelain")).toBe("")
}, 90000)

test.skipIf(!canRun)("a stopped run stops its agents and skips what's left", async () => {
  const { run: started } = await arco("run", "ship", "write d.txt")
  const { run } = await arco("runs", "stop", started.id)
  expect(run.status).toBe("stopped")
  expect(run.steps.filter((s: any) => s.status === "skipped").length).toBe(4)
  const { runs } = await arco("runs")
  expect(runs.map((x: any) => x.status)).toEqual(["stopped", "done", "done"])
}, 30000)
