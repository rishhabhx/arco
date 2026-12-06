/**
 * the Rust daemon (crates/arcod) behind the TypeScript CLI: started by `arco` itself through ARCO_DAEMON_COMMAND,
 * reading the store the TypeScript daemon writes, stopping and restarting the same way. it runs with
 * ARCO_TEST_ARCOD=1 once arcod is built (`cargo build -p arcod`): on the rust-port branch, where the port continues
 * (PORTING.md); main keeps the port as it paused and doesn't test it.
 */
import { afterAll, expect, test } from "bun:test"
import path from "node:path"
import os from "node:os"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync } from "node:fs"
import { Database } from "bun:sqlite"
import { MIGRATIONS, Store } from "../../core/src/platform/store.ts"
import { VERSION } from "../../core/src/version.ts"
import type { SessionInfo } from "../../core/src/types.ts"
import { removeWhenFree } from "../../core/test/support/cleanup.ts"
import { MAIN, isolatedEnv } from "./harness.ts"

const ARCOD = path.resolve(
  import.meta.dir,
  "../../../target/debug",
  process.platform === "win32" ? "arcod.exe" : "arcod",
)
const built = process.env.ARCO_TEST_ARCOD === "1" && existsSync(ARCOD)
const tmp = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "arco-arcod-")))
afterAll(() => removeWhenFree(tmp))

/** an arco home whose daemon is arcod, or the TypeScript daemon to compare it with. */
function home(name: string, daemon: "arcod" | "typescript" = "arcod") {
  const dir = path.join(tmp, name)
  mkdirSync(dir, { recursive: true })
  const env: Record<string, string> = { ...isolatedEnv(dir, name) }
  if (daemon === "arcod") env.ARCO_DAEMON_COMMAND = JSON.stringify([ARCOD])
  else delete env.ARCO_DAEMON_COMMAND
  const run = async (...args: string[]) => {
    const p = Bun.spawn([process.execPath, MAIN, ...args], { env, cwd: tmp, stdout: "pipe", stderr: "pipe" })
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
    return { out, err, code }
  }
  const arco = async (...args: string[]) => {
    const r = await run(...args, "--json")
    if (r.code !== 0) throw new Error(`arco ${args.join(" ")} exited ${r.code}: ${r.err}`)
    return JSON.parse(r.out)
  }
  return { dir: env.ARCO_HOME!, env, run, arco }
}

const session = (id: string, over: Partial<SessionInfo> = {}): SessionInfo => ({
  id,
  title: `session ${id}`,
  kind: "task",
  agent: "claude",
  accountId: "claude:default",
  repoPath: "/repos/shop",
  worktreePath: `/repos/shop.arco/${id}`,
  branch: `arco/${id}`,
  baseRef: "main",
  status: "detached",
  attention: null,
  done: false,
  agentSessionId: null,
  pid: null,
  exitCode: null,
  prompt: "fix the cart",
  parentId: null,
  createdAt: 1_765_000_000_000,
  updatedAt: 1_765_000_100_000,
  lastActivityAt: 1_765_000_050_000,
  attached: 0,
  cols: 120,
  rows: 32,
  meta: { taskType: "bugfix", continuation: { from: "working", at: 1 } },
  ...over,
})

test.skipIf(!built)("arco starts arcod, which lists the sessions the TypeScript store wrote, exactly", async () => {
  const h = home("lists")
  const store = new Store(path.join(h.dir, "arco.db"))
  store.insertSession(session("aa11bb"))
  store.insertSession(session("cc22dd", { createdAt: 1_765_000_200_000, done: true, attention: "permission" }))
  const expected = store.listSessions()
  store.db.close()

  const { sessions } = await h.arco("ls")
  expect(sessions).toEqual(expected)
  // it's arcod that answered: started by arco, reporting arco's version.
  const info = await h.arco("daemon", "start")
  expect(info.version).toBe(VERSION)
  // its sessions' terminals: on Windows Microsoft's ConPTY, which bun install fetches (scripts/fetch-conpty.ts).
  expect(info.pty).toBe(process.platform === "win32" ? "conpty" : "posix")
  expect(readFileSync(path.join(h.dir, "arcod.pid"), "utf8")).toBe(String(info.pid))

  const missing = await h.run("diff", "aa11bb")
  expect(missing.code).toBe(1)
  expect(missing.err).toContain("Unknown method session.diff")

  const restarted = await h.arco("daemon", "restart")
  expect(restarted.before.pid).toBe(info.pid)
  expect(restarted.pid).not.toBe(info.pid)
  expect((await h.arco("ls")).sessions).toEqual(expected)

  const stopped = await h.arco("daemon", "stop")
  expect(stopped.stopped).toBe(true)
  expect(await h.arco("daemon", "stop")).toEqual({ running: false })
})

test.skipIf(!built)(
  "a store an older arco left is copied, then migrated, as the TypeScript daemon does it",
  async () => {
    const h = home("migrates")
    mkdirSync(h.dir, { recursive: true })
    const db = new Database(path.join(h.dir, "arco.db"), { create: true })
    db.exec(MIGRATIONS[0]!)
    db.exec("PRAGMA user_version = 1")
    db.close()

    expect((await h.arco("ls")).sessions).toEqual([])
    const after = new Database(path.join(h.dir, "arco.db"))
    expect(after.query("PRAGMA user_version").get()).toEqual({ user_version: MIGRATIONS.length })
    after.close()
    expect(readdirSync(path.join(h.dir, "backups")).filter((f) => /^arco-v1-.*\.db$/.test(f))).toHaveLength(1)
    await h.arco("daemon", "stop")
  },
)

/** a git repository with one commit, on main. */
function gitRepo(dir: string) {
  mkdirSync(dir, { recursive: true })
  const git = (...a: string[]) => Bun.spawnSync(["git", ...a], { cwd: dir, windowsHide: true })
  git("init", "-q", "-b", "main")
  git("-c", "user.email=t@e", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init")
}

/** an answer with what differs from run to run (new ids, times) replaced, so two daemons' answers compare. */
function steady(v: unknown, ids: Map<string, string>): unknown {
  if (Array.isArray(v)) return v.map((x) => steady(x, ids))
  if (!v || typeof v !== "object") return v
  return Object.fromEntries(
    Object.entries(v).map(([k, x]) => {
      if (["createdAt", "openedAt", "checkedAt"].includes(k)) return [k, typeof x]
      if (k === "id" && typeof x === "string" && /^[0-9a-z]{6}$/.test(x)) {
        if (!ids.has(x)) ids.set(x, `project-${ids.size + 1}`)
        return [k, ids.get(x)]
      }
      return [k, steady(x, ids)]
    }),
  )
}

test.skipIf(!built)(
  "projects and accounts: arcod answers each command as the TypeScript daemon does",
  async () => {
    const work = path.join(tmp, "work")
    for (const r of ["", "api", path.join("web", "app"), path.join("node_modules", "dep"), path.join(".cache", "x")])
      gitRepo(path.join(work, r))
    gitRepo(path.join(work, "api.arco", "task"))
    gitRepo(path.join(tmp, "other", "work"))

    const steps = async (h: ReturnType<typeof home>) => {
      const ids = new Map<string, string>()
      const seen: unknown[] = []
      const step = async (...args: string[]) => {
        const r = await h.run(...args, "--json")
        const err = r.err.trim().split("\n").pop()
        seen.push(steady(r.code === 0 ? JSON.parse(r.out) : { code: r.code, error: err && JSON.parse(err) }, ids))
      }
      await step("project", "add", work)
      await step("project", "add", work + path.sep)
      await step("project", "add", path.join(tmp, "other", "work"))
      await step("project", "add", path.join(tmp, "other"), "--name", "WORK")
      await step("project", "add", path.join(tmp, "nope"))
      await step("project", "rename", "work-2", "Old copy")
      await step("project", "rename", "old copy", "Work")
      await step("project", "rm", "nothing")
      await step("project", "rm", "old copy")
      await step("project", "ls")
      const { accounts } = await h.arco("account", "ls")
      await h.arco("daemon", "stop")
      return { seen, accounts }
    }
    const [rust, ts] = await Promise.all([steps(home("projects-rs")), steps(home("projects-ts", "typescript"))])
    expect(rust.seen).toEqual(ts.seen)
    // the repositories inside, nested ones too; dependency, hidden and worktree folders aren't.
    const added = rust.seen[0] as any
    expect(added.project.repos.map((r: any) => r.rel.replaceAll("\\", "/"))).toEqual([".", "api", "web/app"])
    // the same accounts; who each is signed in as, arcod reports unknown until it can ask the agents.
    const plain = (list: any[]) => list.map(({ status, ...a }) => steady(a, new Map()))
    expect(plain(rust.accounts)).toEqual(plain(ts.accounts))
    expect(rust.accounts.map((a: any) => a.status.signedIn)).toEqual(rust.accounts.map(() => null))
  },
  60_000,
)

async function until<T>(what: string, get: () => Promise<T | null | undefined | false>, ms = 20_000): Promise<T> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const v = await get().catch(() => null)
    if (v) return v
    await Bun.sleep(150)
  }
  throw new Error(`timed out waiting for ${what}`)
}

test.skipIf(!built)(
  "a shell session on arcod: attached, typed into, sized by its client, stopped, and kept across a restart",
  async () => {
    const h = home("shell")
    const { session } = await h.arco("new", "--agent", "shell", "--title", "a shell")
    expect([session.agent, session.kind, session.title, session.status]).toEqual([
      "shell",
      "shell",
      "a shell",
      "starting",
    ])
    Object.assign(process.env, { ARCO_HOME: h.env.ARCO_HOME, ARCO_SOCKET: h.env.ARCO_SOCKET })
    const { ArcoClient } = await import("@arco/core")
    let c = await ArcoClient.connect({ client: "arcod-test", autostart: false })
    const screen = async () => (await c.request("session.screen", { id: session.id })).text as string
    const get = async () => c.request("session.get", { id: session.id })

    let seen = ""
    const a = await c.attach(session.id, {
      cols: 100,
      rows: 30,
      onData: (d) => (seen += new TextDecoder().decode(d)),
    })
    expect(a.session.attached).toBe(1)
    // a shell shows a prompt and is then waiting for the user.
    await until("the shell's prompt", async () => (await get()).status === "waiting" && seen.length > 0)
    // typed over the channel: the input says x$(...), the output x42.
    a.write(`echo "x$(${process.platform === "win32" ? "40+2" : "(40+2)"})"\r`)
    await until("the shell's answer", async () => (await screen()).includes("x42"))
    expect(seen).toContain("x42")
    // the client that claims the terminal sizes it.
    a.resize(90, 25, true)
    await until("the new size", async () => {
      const s = await get()
      return s.cols === 90 && s.rows === 25
    })
    await a.detach()
    expect((await get()).attached).toBe(0)

    await c.request("session.stop", { id: session.id })
    await until("the shell to stop", async () => (await get()).status === "stopped")
    // another shell, still running when the daemon restarts, is kept to continue.
    const { session: other } = await h.arco("new", "--agent", "shell", "--title", "running")
    await until("the second shell", async () => (await c.request("session.get", { id: other.id })).status === "waiting")
    c.close()

    await h.arco("daemon", "restart")
    c = await ArcoClient.connect({ client: "arcod-test", autostart: false })
    const kept = await c.request("session.get", { id: other.id })
    expect([kept.status, (kept.meta.continuation as { cause?: string } | undefined)?.cause]).toEqual([
      "detached",
      "stopped",
    ])
    expect([(await get()).status, await screen()]).toEqual(["stopped", expect.stringContaining("x42")])
    c.close()
    await h.arco("daemon", "stop")
  },
  90_000,
)
