/**
 * Finding skills: catalogs read into an index, search over it and skills.sh, suggestions from a
 * project's stack, what's new since the last look, and the scout. "GitHub" is a folder of local
 * repositories, skills.sh's search a stand-in, and Claude a stand-in that records how it was started.
 */
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test"
import path from "node:path"
import os from "node:os"
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs"
import { OFFICIAL_CATALOGS } from "../../core/src/catalog.ts"
import { detectStack } from "../../core/src/stack.ts"
import { removeWhenFree } from "../../core/test/support/cleanup.ts"
import { envWithBin } from "./env.ts"

const MAIN = path.resolve(import.meta.dir, "../src/main.ts")
const tmp = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "arco-skill-find-")))
const win = process.platform === "win32"
const gh = path.join(tmp, "gh")
const home = path.join(tmp, "home")
const proj = path.join(tmp, "shop")
const fakeBin = path.join(tmp, "bin")
const launches = path.join(tmp, "launches.jsonl")

// skills.sh's search: install counts for what it knows.
const KNOWN = [
  { source: "supabase/agent-skills", skillId: "supabase", installs: 382_700 },
  { source: "supabase/agent-skills", skillId: "supabase-postgres-best-practices", installs: 508_800 },
  { source: "someone/misc", skillId: "supabase-helper", installs: 233 },
  { source: "acme/tools", skillId: "rarely-used-supabase", installs: 12 },
]
const searched: string[] = []
const skillsSh = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(req) {
    const url = new URL(req.url)
    if (url.pathname !== "/api/search") return Response.json({ error: "not_found" }, { status: 404 })
    const q = (url.searchParams.get("q") ?? "").toLowerCase()
    const owner = url.searchParams.get("owner")
    searched.push(q)
    const skills = KNOWN.filter(
      (k) => k.skillId.includes(q.split(" ")[0]!) && (!owner || k.source.startsWith(`${owner}/`)),
    ).map((k) => ({ id: `${k.source}/${k.skillId}`, ...k, name: k.skillId }))
    return Response.json({ query: q, searchType: "fuzzy", skills, count: skills.length })
  },
})

const env: Record<string, string> = {
  ...envWithBin(fakeBin),
  ARCO_HOME: home,
  ARCO_SOCKET: win ? `\\\\.\\pipe\\arco-skill-find-${process.pid}` : path.join(tmp, "s.sock"),
  ARCO_SELF: JSON.stringify([process.execPath, MAIN]),
  ARCO_WATCH: "0",
  ARCO_AGENTS_DIR: path.join(tmp, "agents"),
  ARCO_GEMINI_HOME: path.join(tmp, "gemini"),
  ARCO_GITHUB_ORIGIN: `file://${win ? "/" : ""}${gh.split(path.sep).join("/")}`,
  ARCO_SKILLS_SH_ORIGIN: `http://127.0.0.1:${skillsSh.port}`,
  CLAUDE_CONFIG_DIR: path.join(tmp, "claude"),
  CODEX_HOME: path.join(tmp, "codex"),
  GROK_HOME: path.join(tmp, "grok"),
  XDG_STATE_HOME: "",
  FAKE_LAUNCH_LOG: launches,
  ARCO_FRESH_PATH: "0",
}
delete env.ARCO_SESSION_ID

async function run(args: string[], cwd = proj) {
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
async function arco(args: string[], cwd = proj) {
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
function skill(dir: string, name: string, description: string) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n\nBody.\n`)
}
/** A "GitHub" repository of skills: a working copy (to change later) and its bare origin. */
function repo(ownerRepo: string, skills: [string, string][]) {
  const work = path.join(tmp, "work", ownerRepo)
  for (const [n, d] of skills) skill(path.join(work, "skills", n), n, d)
  git(work, "init", "-q", "-b", "main")
  git(work, "add", "-A")
  git(work, "commit", "-q", "-m", "skills")
  const bare = path.join(gh, `${ownerRepo}.git`)
  mkdirSync(path.dirname(bare), { recursive: true })
  git(tmp, "clone", "-q", "--bare", work, bare)
  git(work, "remote", "add", "origin", bare)
  return work
}
let tools = ""

beforeAll(() => {
  repo("supabase/agent-skills", [
    ["supabase", "Use for any task involving Supabase: database, auth, edge functions."],
    ["supabase-postgres-best-practices", "Postgres best practices maintained by Supabase."],
  ])
  tools = repo("acme/tools", [
    ["expo-supabase", "Supabase in an Expo app."],
    ["deploy-tool", "Deploys things."],
  ])
  // Only one official catalog is read here; the rest are hidden.
  mkdirSync(home, { recursive: true })
  const hide = OFFICIAL_CATALOGS.map((c) => c.source).filter((s) => s !== "supabase/agent-skills")
  writeFileSync(path.join(home, "config.toml"), `[skills]\nhide = ${JSON.stringify(hide)}\n`)
  // A Next.js shop on Supabase.
  mkdirSync(proj, { recursive: true })
  writeFileSync(
    path.join(proj, "package.json"),
    JSON.stringify({ name: "shop", dependencies: { next: "16", react: "19", "@supabase/supabase-js": "2" } }),
  )
  git(proj, "init", "-q", "-b", "main")
  git(proj, "add", "-A")
  git(proj, "commit", "-q", "-m", "init")
  // Claude: a stand-in that records how it was started.
  mkdirSync(fakeBin, { recursive: true })
  mkdirSync(path.join(tmp, "claude"), { recursive: true })
  const script = path.join(fakeBin, "fake-launch-claude.cjs")
  copyFileSync(path.join(import.meta.dir, "fakes", "fake-launch.cjs"), script)
  if (win) writeFileSync(path.join(fakeBin, "claude.cmd"), `@ECHO off\r\nnode "%dp0%\\fake-launch-claude.cjs" %*\r\n`)
  else {
    writeFileSync(path.join(fakeBin, "claude"), `#!/bin/sh\nexec node "${script}" "$@"\n`)
    chmodSync(path.join(fakeBin, "claude"), 0o755)
  }
})

afterAll(async () => {
  await run(["daemon", "stop"])
  skillsSh.stop(true)
  await Bun.sleep(400)
  await removeWhenFree(tmp)
}, 30000)

setDefaultTimeout(60_000)

test("a project's stack is read from its manifests, with where each part was seen", () => {
  const signals = detectStack(proj)
  expect(signals.map((s) => s.topic)).toEqual(
    expect.arrayContaining(["next.js", "react", "supabase", "postgres", "web"]),
  )
  expect(signals.find((s) => s.topic === "supabase")!.why).toBe("package.json: @supabase/supabase-js")
  // Vercel only when the project shows it deploys there.
  expect(signals.some((s) => s.topic === "vercel")).toBe(false)
})

test("catalogs are read into an index; a catalog of your own joins the official ones", async () => {
  const before = await arco(["skills", "catalogs"])
  expect(before.catalogs).toEqual([
    expect.objectContaining({ source: "supabase/agent-skills", official: true, owner: "Supabase", indexedAt: null }),
  ])
  const r = await arco(["skills", "refresh"])
  expect(r.skills).toBe(2)
  const added = await arco(["skills", "catalogs", "add", "acme/tools"])
  expect(added).toMatchObject({ source: "acme/tools", count: 2, error: null })
  const after = await arco(["skills", "catalogs"])
  expect(after.catalogs.map((c: any) => [c.source, c.official, c.count])).toEqual([
    ["supabase/agent-skills", true, 2],
    ["acme/tools", false, 2],
  ])
  expect(readFileSync(path.join(home, "config.toml"), "utf8")).toContain('catalogs = [ "acme/tools" ]')
})

test("search ranks the catalogs' and skills.sh's matches: text, then official, then installs", async () => {
  const r = await arco(["skills", "search", "supabase"])
  const ids = r.hits.map((h: any) => h.id)
  expect(ids[0]).toBe("supabase/agent-skills/supabase")
  expect(r.hits[0]).toMatchObject({ official: true, installs: 382_700, from: ["catalog", "skills.sh"] })
  // Known only to skills.sh, and only to the catalog: both found.
  expect(ids).toContain("someone/misc/supabase-helper")
  expect(r.hits.find((h: any) => h.id === "acme/tools/expo-supabase")).toMatchObject({
    official: false,
    installs: null,
    from: ["catalog"],
  })
})

test("suggestions fit the project: its stack's skills, not other platforms', not installed, not unused", async () => {
  await arco(["skills", "add", "supabase/agent-skills/supabase-postgres-best-practices"])
  const r = await arco(["skills", "suggest"])
  expect(r.signals.map((s: any) => s.topic)).toContain("supabase")
  const ids = r.suggestions.map((s: any) => s.id)
  expect(ids[0]).toBe("supabase/agent-skills/supabase")
  expect(r.suggestions[0].reasons).toContain("package.json: @supabase/supabase-js")
  // Installed already; for Expo, which the shop doesn't use; used by hardly anyone.
  expect(ids).not.toContain("supabase/agent-skills/supabase-postgres-best-practices")
  expect(ids).not.toContain("acme/tools/expo-supabase")
  expect(ids).not.toContain("acme/tools/rarely-used-supabase")
})

test("news says what the catalogs gained since the last look", async () => {
  // The first reading is all new, and none of it news.
  expect((await arco(["skills", "news", "--project"])).skills).toEqual([])
  skill(path.join(tools, "skills", "release-notes"), "release-notes", "Writes release notes from the git log.")
  git(tools, "add", "-A")
  git(tools, "commit", "-q", "-m", "more")
  git(tools, "push", "-q", "origin", "main")
  await arco(["skills", "refresh"])
  const news = await arco(["skills", "news"])
  expect(news.skills.map((s: any) => `${s.source}/${s.name}`)).toEqual(["acme/tools/release-notes"])
  expect((await arco(["skills", "news"])).skills).toEqual([])

  // Removing a catalog of your own drops it; an official one is hidden.
  await arco(["skills", "catalogs", "rm", "acme/tools"])
  await arco(["skills", "catalogs", "rm", "supabase/agent-skills"])
  expect((await arco(["skills", "catalogs"])).catalogs).toEqual([])
  expect((await arco(["skills", "search", "release", "--no-online"])).hits).toEqual([])
})

test("the scout is a read-only research agent on a cheap model, told what the project has", async () => {
  const r = await arco(["skills", "scout"])
  expect(r.session).toMatchObject({ agent: "claude", title: "scout skills for shop" })
  expect(r.session.meta).toMatchObject({ role: "research", scout: true, model: "haiku" })
  const launch = await (async () => {
    for (let i = 0; i < 100; i++) {
      if (existsSync(launches)) {
        const l = readFileSync(launches, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((x) => JSON.parse(x))
          .find((x) => x.session === r.session.id)
        if (l) return l
      }
      await Bun.sleep(200)
    }
    throw new Error("the scout never started")
  })()
  expect(launch.args).toEqual(expect.arrayContaining(["--model", "haiku"]))
  const prompt = launch.args[launch.args.length - 1]
  expect(prompt).toContain("supabase (package.json: @supabase/supabase-js)")
  expect(prompt).toContain("Skills it already has: supabase-postgres-best-practices")
  expect(prompt).toContain("Don't install or change anything.")
  await arco(["stop", r.session.id])
})
