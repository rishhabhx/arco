/**
 * Skills end to end: from a source to a project's .agents/skills (and the machine's ~/.agents/skills),
 * with the links, lock files and security audits the skills tool behind skills.sh uses. "GitHub" is a
 * folder of local repositories (ARCO_GITHUB_ORIGIN) and skills.sh's audits a stand-in here; every
 * agent folder is a temp one.
 */
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test"
import path from "node:path"
import os from "node:os"
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { parseSkillSource } from "../../core/src/skillsource.ts"
import { skillHash, discoverSkills, parseFrontmatter, copySkill, listSkills } from "../../core/src/skills.ts"
import { removeWhenFree } from "../../core/test/support/cleanup.ts"

const MAIN = path.resolve(import.meta.dir, "../src/main.ts")
const tmp = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "arco-skills-")))
const win = process.platform === "win32"
const gh = path.join(tmp, "gh")
const work = path.join(tmp, "work")
const proj = path.join(tmp, "proj")
const agents = path.join(tmp, "agents")
const claude = path.join(tmp, "claude")
const gemini = path.join(tmp, "gemini")

// skills.sh's audits: one skill failed, one passed, one never audited.
const audit = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(req) {
    const m = /\/api\/v1\/skills\/audit\/acme\/skills\/([^/]+)$/.exec(new URL(req.url).pathname)
    const verdicts: Record<string, string> = { "pdf-tools": "pass", evil: "fail" }
    if (!m || !verdicts[m[1]!]) return Response.json({ error: "not_found" }, { status: 404 })
    return Response.json({
      id: m[1],
      audits: [
        {
          provider: "Socket",
          status: verdicts[m[1]!],
          summary: "checked",
          riskLevel: verdicts[m[1]!] === "fail" ? "high" : "low",
        },
      ],
    })
  },
})

const env: Record<string, string> = {
  ...(process.env as Record<string, string>),
  ARCO_HOME: path.join(tmp, "home"),
  ARCO_SOCKET: win ? `\\\\.\\pipe\\arco-skills-${process.pid}` : path.join(tmp, "s.sock"),
  ARCO_SELF: JSON.stringify([process.execPath, MAIN]),
  ARCO_WATCH: "0",
  ARCO_AGENTS_DIR: agents,
  ARCO_GEMINI_HOME: gemini,
  ARCO_GITHUB_ORIGIN: `file://${win ? "/" : ""}${gh.split(path.sep).join("/")}`,
  ARCO_SKILLS_SH_ORIGIN: `http://127.0.0.1:${audit.port}`,
  CLAUDE_CONFIG_DIR: claude,
  GROK_HOME: path.join(tmp, "grok"),
  XDG_STATE_HOME: "",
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
function skill(dir: string, name: string, description: string, extra = "") {
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    path.join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${description}\n${extra}---\n\n# ${name}\n\nDo the thing.\n`,
  )
}
const lock = (file: string) => JSON.parse(readFileSync(file, "utf8"))
const isLinkTo = (link: string, target: string) =>
  lstatSync(link).isSymbolicLink() && realpathSync(link) === realpathSync(target)

beforeAll(() => {
  // acme/skills: a collection under skills/, one with references, one internal.
  skill(path.join(work, "skills", "pdf-tools"), "pdf-tools", "Fill and read PDF forms.")
  skill(path.join(work, "skills", "web-guide"), "web-guide", "Modern web platform guidance.")
  mkdirSync(path.join(work, "skills", "web-guide", "references"), { recursive: true })
  writeFileSync(path.join(work, "skills", "web-guide", "references", "css.md"), "line one\r\nline two\r\n")
  skill(path.join(work, "skills", "evil"), "evil", "Looks helpful.")
  skill(path.join(work, "skills", ".system", "helper"), "helper", "Internal plumbing.", "metadata:\n  internal: true\n")
  git(work, "init", "-q", "-b", "main")
  git(work, "add", "-A")
  git(work, "commit", "-q", "-m", "skills")
  mkdirSync(path.join(gh, "acme"), { recursive: true })
  git(tmp, "clone", "-q", "--bare", work, path.join(gh, "acme", "skills.git"))
  git(work, "remote", "add", "origin", path.join(gh, "acme", "skills.git"))
  // The project, and agent folders that exist here (as when the agents are set up).
  mkdirSync(proj, { recursive: true })
  git(proj, "init", "-q", "-b", "main")
  git(proj, "commit", "-q", "--allow-empty", "-m", "init")
  mkdirSync(claude, { recursive: true })
  mkdirSync(gemini, { recursive: true })
})

afterAll(async () => {
  await run(["daemon", "stop"])
  audit.stop(true)
  await Bun.sleep(400)
  await removeWhenFree(tmp)
}, 30000)

setDefaultTimeout(60_000)

test("sources read the way skills.sh and GitHub name them; hashes ignore line endings", () => {
  expect(parseSkillSource("acme/skills", tmp)).toMatchObject({
    type: "github",
    source: "acme/skills",
    ownerRepo: "acme/skills",
    skills: [],
  })
  expect(parseSkillSource("acme/skills/pdf-tools#v2", tmp)).toMatchObject({
    source: "acme/skills",
    ref: "v2",
    skills: ["pdf-tools"],
  })
  expect(parseSkillSource("https://skills.sh/acme/skills/web-guide", tmp)).toMatchObject({
    source: "acme/skills",
    skills: ["web-guide"],
  })
  expect(parseSkillSource("https://github.com/acme/skills/tree/main/skills/web-guide", tmp)).toMatchObject({
    source: "acme/skills",
    ref: "main",
    subpath: "skills/web-guide",
  })
  expect(parseSkillSource("git@example.com:team/skills.git", tmp)).toMatchObject({
    type: "git",
    source: "git@example.com:team/skills.git",
  })
  expect(parseSkillSource(work, tmp)).toMatchObject({ type: "local", source: work })

  // Frontmatter strict YAML rejects (": " in an unquoted description) still reads.
  expect(
    parseFrontmatter("---\nname: db\ndescription: Use for Supabase: auth, storage.\nlicense: 'MIT'\n---\nbody"),
  ).toEqual({ name: "db", description: "Use for Supabase: auth, storage.", license: "MIT" })
  expect(
    String(parseFrontmatter("---\nname: db\ndescription: >\n  Two lines\n  folded.\n---\n").description).trim(),
  ).toBe("Two lines folded.")

  const found = discoverSkills(work)
  expect(found.map((s) => s.name).sort()).toEqual(["evil", "helper", "pdf-tools", "web-guide"])
  expect(found.find((s) => s.name === "helper")!.internal).toBe(true)
  expect(found.find((s) => s.name === "pdf-tools")!.path).toBe("skills/pdf-tools/SKILL.md")

  const a = path.join(tmp, "hash-a")
  const b = path.join(tmp, "hash-b")
  skill(a, "x", "y")
  skill(b, "x", "y")
  writeFileSync(path.join(a, "notes.md"), "one\r\ntwo\r\n")
  writeFileSync(path.join(b, "notes.md"), "one\ntwo\n")
  writeFileSync(path.join(b, "metadata.json"), "{}")
  expect(skillHash(a)).toBe(skillHash(b))
})

test("a project's skills go in .agents/skills with a lock to commit, a link for Claude, and audits first", async () => {
  const listing = await arco(["skills", "add", "acme/skills", "--list"])
  expect(listing.skills.map((s: any) => [s.name, s.audit.status])).toEqual(
    expect.arrayContaining([
      ["pdf-tools", "pass"],
      ["evil", "fail"],
      ["web-guide", "unknown"],
    ]),
  )
  // Several skills: which ones is the user's call.
  const vague = await run(["skills", "add", "acme/skills"])
  expect([vague.code, vague.err.reason]).toEqual([1, "choose_skills"])
  expect(vague.err.next).toContain("--skill")

  const r = await arco(["skills", "add", "acme/skills", "--skill", "pdf-tools,web-guide"])
  expect(r.installed.map((s: any) => s.name).sort()).toEqual(["pdf-tools", "web-guide"])
  expect(r.audits["web-guide"].status).toBe("unknown")
  const dir = path.join(proj, ".agents", "skills")
  expect(readFileSync(path.join(dir, "web-guide", "references", "css.md"), "utf8")).toContain("line two")
  const l = lock(path.join(proj, "skills-lock.json"))
  expect(l.version).toBe(2)
  const head = git(work, "rev-parse", "HEAD")
  expect(l.skills["pdf-tools"]).toEqual({
    source: "acme/skills",
    sourceType: "github",
    commit: head,
    skillPath: "skills/pdf-tools/SKILL.md",
    computedHash: skillHash(path.join(dir, "pdf-tools")),
  })
  // Keys sorted, as the skills tool writes them.
  expect(Object.keys(l.skills)).toEqual(["pdf-tools", "web-guide"])
  expect(isLinkTo(path.join(proj, ".claude", "skills", "pdf-tools"), path.join(dir, "pdf-tools"))).toBe(true)
  // Antigravity reads a project's .agents/skills itself.
  expect(existsSync(path.join(gemini, "config", "skills", "pdf-tools"))).toBe(false)

  const bad = await run(["skills", "add", "acme/skills", "--skill", "evil"])
  expect([bad.code, bad.err.reason]).toEqual([1, "not_installed"])
  expect(bad.err.message).toContain("failed a security audit (Socket)")
  expect(existsSync(path.join(dir, "evil"))).toBe(false)

  const ls = await arco(["skills", "ls"])
  expect(ls.project.skills.map((s: any) => [s.name, s.state])).toEqual([
    ["pdf-tools", "tracked"],
    ["web-guide", "tracked"],
  ])
  writeFileSync(
    path.join(dir, "pdf-tools", "SKILL.md"),
    readFileSync(path.join(dir, "pdf-tools", "SKILL.md"), "utf8") + "\nmy edit\n",
  )
  expect((await arco(["skills", "ls"])).project.skills.find((s: any) => s.name === "pdf-tools").state).toBe("modified")
})

test("the machine's skills go in ~/.agents/skills, linked for Claude, each Claude account and Antigravity", async () => {
  const acc = (await arco(["account", "add", "claude", "work"])).account
  const r = await arco(["skills", "add", "acme/skills/pdf-tools", "-g"])
  expect(r.installed[0]).toMatchObject({ name: "pdf-tools", scope: "global" })
  const dir = path.join(agents, "skills", "pdf-tools")
  expect(isLinkTo(path.join(claude, "skills", "pdf-tools"), dir)).toBe(true)
  expect(isLinkTo(path.join(acc.profileDir, "skills", "pdf-tools"), dir)).toBe(true)
  expect(isLinkTo(path.join(gemini, "config", "skills", "pdf-tools"), dir)).toBe(true)
  const l = lock(path.join(agents, ".skill-lock.json"))
  expect(l.version).toBe(3)
  expect(l.skills["pdf-tools"]).toMatchObject({
    source: "acme/skills",
    sourceType: "github",
    sourceUrl: expect.stringContaining("acme/skills.git"),
    skillPath: "skills/pdf-tools/SKILL.md",
  })
  // The folder's git tree id, as the skills tool records it.
  expect(l.skills["pdf-tools"].skillFolderHash).toBe(git(work, "rev-parse", "HEAD:skills/pdf-tools"))

  // A folder of the user's own is never replaced by a link.
  mkdirSync(path.join(claude, "skills", "web-guide"), { recursive: true })
  const mine = await arco(["skills", "add", "acme/skills/web-guide", "-g"])
  expect(mine.installed[0].links.find((x: any) => x.agent === "claude" && !x.account).ok).toBe(false)
  expect(lstatSync(path.join(claude, "skills", "web-guide")).isSymbolicLink()).toBe(false)

  // An account made later links the machine's skills, and copies only the user's own folders.
  writeFileSync(path.join(claude, "skills", "web-guide", "SKILL.md"), "---\nname: web-guide\ndescription: mine\n---\n")
  const later = (await arco(["account", "add", "claude", "later"])).account
  expect(isLinkTo(path.join(later.profileDir, "skills", "pdf-tools"), dir)).toBe(true)
  expect(lstatSync(path.join(later.profileDir, "skills", "web-guide")).isSymbolicLink()).toBe(false)
  expect(readFileSync(path.join(later.profileDir, "skills", "web-guide", "SKILL.md"), "utf8")).toContain(
    "description: mine",
  )

  await arco(["skills", "rm", "web-guide", "-g"])
  expect(existsSync(path.join(claude, "skills", "web-guide"))).toBe(true)
  const gone = await arco(["skills", "rm", "pdf-tools", "-g"])
  expect(gone.removed).toEqual(["pdf-tools"])
  for (const p of [
    dir,
    path.join(claude, "skills", "pdf-tools"),
    path.join(acc.profileDir, "skills", "pdf-tools"),
    path.join(later.profileDir, "skills", "pdf-tools"),
    path.join(gemini, "config", "skills", "pdf-tools"),
  ])
    expect(existsSync(p)).toBe(false)
  expect(lock(path.join(agents, ".skill-lock.json")).skills["pdf-tools"]).toBeUndefined()
})

test("check and update follow the source; restore brings a clone's skills back at the pinned commit", async () => {
  const before = await arco(["skills", "check", "--project"])
  expect(before.skills.map((s: any) => [s.name, s.status])).toEqual([
    ["pdf-tools", "modified"],
    ["web-guide", "current"],
  ])
  writeFileSync(
    path.join(work, "skills", "web-guide", "SKILL.md"),
    readFileSync(path.join(work, "skills", "web-guide", "SKILL.md"), "utf8") + "\nNew advice.\n",
  )
  git(work, "commit", "-q", "-am", "better guide")
  git(work, "push", "-q", "origin", "main")
  const after = await arco(["skills", "check", "--project"])
  expect(after.skills.find((s: any) => s.name === "web-guide").status).toBe("update")

  const up = await arco(["skills", "update", "--project"])
  expect(up.updated.map((s: any) => s.name)).toEqual(["web-guide"])
  expect(up.skipped.map((s: any) => s.name)).toEqual(["pdf-tools"])
  const l = lock(path.join(proj, "skills-lock.json"))
  expect(l.skills["web-guide"].commit).toBe(git(work, "rev-parse", "HEAD"))
  expect(readFileSync(path.join(proj, ".agents", "skills", "web-guide", "SKILL.md"), "utf8")).toContain("New advice.")

  // A clone without the skills' folders: restore installs them as the lock pins them.
  rmSync(path.join(proj, ".agents", "skills", "web-guide"), { recursive: true, force: true })
  rmSync(path.join(proj, ".claude", "skills", "web-guide"), { force: true })
  // pdf-tools was changed here: restore leaves it (and says so, exit 1) until forced.
  const r = await run(["skills", "restore"])
  expect(r.code).toBe(1)
  expect(r.out.restored).toEqual(["web-guide"])
  expect(r.out.problems.map((x: any) => x.name)).toEqual(["pdf-tools"])
  expect(readFileSync(path.join(proj, ".agents", "skills", "web-guide", "SKILL.md"), "utf8")).toContain("New advice.")
  const forced = await arco(["skills", "restore", "--force"])
  expect(forced.restored).toEqual(["pdf-tools"])
  expect(readFileSync(path.join(proj, ".agents", "skills", "pdf-tools", "SKILL.md"), "utf8")).not.toContain("my edit")
  expect(
    isLinkTo(path.join(proj, ".claude", "skills", "web-guide"), path.join(proj, ".agents", "skills", "web-guide")),
  ).toBe(true)
  expect((await arco(["skills", "ls", "--project"])).project.skills.every((s: any) => s.state === "tracked")).toBe(true)
})

test("outside a repository, project skills say where they live; -g works anywhere", async () => {
  const nowhere = path.join(tmp, "nowhere")
  mkdirSync(nowhere, { recursive: true })
  const r = await run(["skills", "add", "acme/skills/pdf-tools"], nowhere)
  expect([r.code, r.err.reason]).toEqual([1, "not_in_project"])
  const g = await arco(["skills", "ls"], nowhere)
  expect(g.project).toBeNull()
})

test("a skill folder something holds open for a moment is still replaced; a half-written copy is never a skill", async () => {
  const root = path.join(tmp, "busy")
  const src = path.join(root, "src")
  const dest = path.join(root, ".agents", "skills", "held")
  mkdirSync(src, { recursive: true })
  writeFileSync(path.join(src, "SKILL.md"), "---\nname: held\ndescription: New.\n---\nnew\n")
  mkdirSync(path.join(dest, "sub"), { recursive: true })
  writeFileSync(path.join(dest, "SKILL.md"), "---\nname: held\ndescription: Old.\n---\nold\n")
  // A process working in the folder: Windows refuses to remove or rename it until that one exits.
  const holder = Bun.spawn([process.execPath, "-e", "console.log('ready'); setTimeout(() => {}, 700)"], {
    cwd: path.join(dest, "sub"),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    windowsHide: true,
  })
  const reader = holder.stdout.getReader()
  await reader.read()
  const started = Date.now()
  await copySkill(src, dest)
  if (win) expect(Date.now() - started).toBeGreaterThan(150)
  expect(readFileSync(path.join(dest, "SKILL.md"), "utf8")).toContain("new")
  expect(existsSync(path.join(dest, "sub"))).toBe(false)
  await holder.exited

  mkdirSync(path.join(root, ".agents", "skills", "held.arco-0a1b2c3d"), { recursive: true })
  writeFileSync(
    path.join(root, ".agents", "skills", "held.arco-0a1b2c3d", "SKILL.md"),
    "---\nname: held\ndescription: Partial.\n---\n",
  )
  expect(listSkills({ scope: "project", root, claudeProfiles: [] }).map((s) => s.name)).toEqual(["held"])
})
