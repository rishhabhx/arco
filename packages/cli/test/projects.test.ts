/**
 * Projects: saved folders, each one repo or a parent of several. Repositories are found inside
 * (nested ones too; dependency, hidden and worktree folders are not), names default to the folder's
 * and stay unique, and a session belongs to the project its repository is in.
 */
import { afterAll, beforeAll, expect, test } from "bun:test"
import path from "node:path"
import os from "node:os"
import { mkdirSync, mkdtempSync, rmSync, existsSync, realpathSync } from "node:fs"
import { removeWhenFree } from "../../core/test/support/cleanup.ts"

const MAIN = path.resolve(import.meta.dir, "../src/main.ts")
const tmp = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "arco-projects-")))
const product = path.join(tmp, "product")
const solo = path.join(tmp, "solo")
const env = {
  ...process.env,
  ARCO_HOME: path.join(tmp, "home"),
  // Skills of the machine's own stay out of it (Claude launches link them).
  ARCO_AGENTS_DIR: path.join(tmp, "agents"),
  ARCO_GEMINI_HOME: path.join(tmp, "gemini"),
  ARCO_SOCKET: process.platform === "win32" ? `\\\\.\\pipe\\arco-projects-${process.pid}` : path.join(tmp, "s.sock"),
  ARCO_SELF: JSON.stringify([process.execPath, MAIN]),
  ARCO_WATCH: "0",
}

async function run(...args: string[]): Promise<{ code: number; json: any; err: string }> {
  const p = Bun.spawn([process.execPath, MAIN, ...args, "--json"], { env, cwd: tmp, stdout: "pipe", stderr: "pipe" })
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  return { code, json: out.trim() ? JSON.parse(out) : null, err }
}
async function arco(...args: string[]) {
  const r = await run(...args)
  if (r.code !== 0) throw new Error(`arco ${args.join(" ")} exited ${r.code}: ${r.err}`)
  return r.json
}

function repo(dir: string) {
  mkdirSync(dir, { recursive: true })
  const git = (...a: string[]) => Bun.spawnSync(["git", ...a], { cwd: dir })
  git("init", "-q", "-b", "main")
  git("-c", "user.email=t@e", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init")
}

beforeAll(() => {
  // A product folder that is a repo itself, with its own repos inside (one nested two deep).
  repo(product)
  repo(path.join(product, "backend"))
  repo(path.join(product, "frontend"))
  repo(path.join(product, "admin", "panel"))
  mkdirSync(path.join(product, "docs"), { recursive: true })
  // Never a project's own repos: dependencies, hidden folders, arco's worktree folders.
  repo(path.join(product, "node_modules", "dep"))
  repo(path.join(product, ".cache", "thing"))
  repo(path.join(product, "backend.arco", "some-task"))
  repo(solo)
  repo(path.join(tmp, "elsewhere", "product"))
  // Nine repos: a busy machine takes longer than the default 5 seconds.
}, 60000)

afterAll(async () => {
  try {
    await arco("daemon", "stop")
  } catch {}
  await Bun.sleep(400)
  await removeWhenFree(tmp)
}, 30000)

test("a parent folder is saved with every repo inside it", async () => {
  const r = await arco("project", "add", product)
  expect(r.added).toBe(true)
  expect(r.project.name).toBe("product")
  expect(r.project.exists).toBe(true)
  expect(r.project.repos.map((x: any) => x.rel.replaceAll("\\", "/"))).toEqual([
    ".",
    "admin/panel",
    "backend",
    "frontend",
  ])
  expect(r.project.repos.every((x: any) => x.branch === "main")).toBe(true)
  // The same folder again is the same project.
  const again = await arco("project", "add", product + path.sep)
  expect([again.added, again.project.id]).toEqual([false, r.project.id])
}, 30000)

test("names default to the folder's, stay unique, and can be chosen", async () => {
  const other = await arco("project", "add", path.join(tmp, "elsewhere", "product"))
  expect(other.project.name).toBe("product-2")
  const named = await arco("project", "add", solo, "--name", "My App")
  expect(named.project.name).toBe("My App")
  expect(named.project.repos.map((x: any) => x.rel)).toEqual(["."])
  const taken = await run("project", "add", path.join(tmp, "elsewhere"), "--name", "my app")
  expect(taken.code).toBe(1)
  expect(JSON.parse(taken.err || "{}").reason ?? taken.err).toContain("name_taken")
  const missing = await run("project", "add", path.join(tmp, "nope"))
  expect(missing.code).toBe(1)
  const { projects } = await arco("project", "ls")
  expect(projects.map((p: any) => p.name).sort()).toEqual(["My App", "product", "product-2"])
}, 30000)

test("a session belongs to the project its repository is in", async () => {
  // `arco new` works where it is started: here, the product's backend repo.
  const p = Bun.spawn(
    [process.execPath, MAIN, "new", "--agent", "shell", "--worktree", "--title", "api work", "--json"],
    {
      env,
      cwd: path.join(product, "backend"),
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  const [out] = await Promise.all([new Response(p.stdout).text(), p.exited])
  const session = JSON.parse(out).session
  expect(session.repoPath).toBe(path.join(product, "backend"))
  const shown = await arco("project", "show", "product")
  expect(shown.sessions.map((x: any) => x.id)).toContain(session.id)
  const app = await arco("project", "show", "my app")
  expect(app.sessions.map((x: any) => x.id)).not.toContain(session.id)
}, 30000)

test("rename and remove leave the folder alone; a moved folder is reported, not dropped", async () => {
  const renamed = (await arco("project", "rename", "product-2", "Old copy")).project
  expect(renamed.name).toBe("Old copy")
  const removed = await arco("project", "rm", "old copy")
  expect(removed.removed.name).toBe("Old copy")
  expect(existsSync(path.join(tmp, "elsewhere", "product"))).toBe(true)

  const gone = path.join(tmp, "gone")
  repo(gone)
  await arco("project", "add", gone)
  rmSync(gone, { recursive: true, force: true })
  const { projects } = await arco("project", "ls")
  const p = projects.find((x: any) => x.name === "gone")
  expect([p.exists, p.repos.length]).toEqual([false, 0])
}, 30000)
