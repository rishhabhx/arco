/**
 * Claude Code's links to a project's skills, as git sees them. where symlinks can be made, a link is
 * a relative symlink git shares as one. on Windows without Developer Mode it's a junction, which git
 * would commit as a second copy: it stays out of git on that machine (.git/info/exclude). a copy
 * committed instead of a link, or a link git checked out as a file, is put right.
 */
import { afterAll, expect, test } from "bun:test"
import path from "node:path"
import os from "node:os"
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { linkKind, linkSkill, removeSkill, repairProjectLinks, type ScopeRef } from "../src/skills/skills.ts"
import { removeWhenFree } from "./support/cleanup.ts"

const win = process.platform === "win32"
const tmp = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "arco-skill-links-")))
const claude = path.join(tmp, "claude")
mkdirSync(claude, { recursive: true })
const saved = { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, ARCO_LINKS: process.env.ARCO_LINKS }
process.env.CLAUDE_CONFIG_DIR = claude
delete process.env.ARCO_LINKS
const symlinks = linkKind() === "symlink"

function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe", windowsHide: true })
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`)
  return r.stdout.toString().trim()
}

function skill(dir: string, name: string, body = "Use it.") {
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: The ${name} skill.\n---\n${body}\n`)
}

/** a repository with skills committed in .agents/skills. */
function repo(name: string, skills: string[]): ScopeRef {
  const root = path.join(tmp, name)
  mkdirSync(root, { recursive: true })
  git(root, "init", "-q", "-b", "main")
  git(root, "config", "user.email", "t@example.com")
  git(root, "config", "user.name", "t")
  git(root, "config", "core.autocrlf", "false")
  for (const s of skills) skill(path.join(root, ".agents", "skills", s), s)
  git(root, "add", "-A")
  git(root, "commit", "-q", "-m", "skills")
  return { scope: "project", root, claudeProfiles: [] }
}

const sameDir = (a: string, b: string) => realpathSync(a) === realpathSync(b)
const exclude = (root: string) => readFileSync(path.join(root, ".git", "info", "exclude"), "utf8")

afterAll(async () => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  await removeWhenFree(tmp)
})

test.skipIf(!win)(
  "without symlinks, Claude's link is a junction git never sees, and removing it lets the path back",
  async () => {
    process.env.ARCO_LINKS = "junction"
    try {
      const ref = repo("junctions", ["demo"])
      const root = ref.root!
      const link = path.join(root, ".claude", "skills", "demo")
      expect(linkSkill(ref, "demo").every((l) => l.ok)).toBe(true)
      expect(path.isAbsolute(readlinkSync(link))).toBe(true)
      expect(sameDir(link, path.join(root, ".agents", "skills", "demo"))).toBe(true)
      expect(exclude(root)).toContain("/.claude/skills/demo/")
      // Git would otherwise read through the junction and offer a second copy of the skill.
      expect(git(root, "status", "--porcelain", "-uall")).toBe("")
      expect(repairProjectLinks(ref).changes).toEqual([])

      await removeSkill(ref, "demo")
      expect(existsSync(link)).toBe(false)
      expect(exclude(root)).not.toContain("arco")
    } finally {
      delete process.env.ARCO_LINKS
    }
  },
)

test("a copy of a skill where its link belongs becomes the link; one that differs is left alone", () => {
  const ref = repo("copies", ["demo", "other"])
  const root = ref.root!
  const claudeSkills = path.join(root, ".claude", "skills")
  // as git on Windows commits a junction: the skill's files, again, under .claude/skills.
  cpSync(path.join(root, ".agents", "skills", "demo"), path.join(claudeSkills, "demo"), { recursive: true })
  skill(path.join(claudeSkills, "other"), "other", "Edited here.")

  const r = repairProjectLinks(ref)
  expect(r.changes.map((c) => [c.name, c.what])).toEqual([
    ["demo", "copy"],
    ["other", "left"],
  ])
  expect(lstatSync(path.join(claudeSkills, "demo")).isSymbolicLink()).toBe(true)
  expect(sameDir(path.join(claudeSkills, "demo"), path.join(root, ".agents", "skills", "demo"))).toBe(true)
  expect(lstatSync(path.join(claudeSkills, "other")).isSymbolicLink()).toBe(false)
  expect(readFileSync(path.join(claudeSkills, "other", "SKILL.md"), "utf8")).toContain("Edited here.")
})

test.skipIf(!symlinks)(
  "where symlinks can be made, git shares the link as one, and a checkout that made it a file gets it back",
  () => {
    const ref = repo("symlinks", ["demo"])
    const root = ref.root!
    const rel = ".claude/skills/demo"
    const link = path.join(root, ".claude", "skills", "demo")
    expect(linkSkill(ref, "demo").every((l) => l.ok)).toBe(true)
    expect(path.isAbsolute(readlinkSync(link))).toBe(false)
    git(root, "add", "-A")
    expect(git(root, "ls-files", "-s", "--", rel)).toStartWith("120000 ")
    expect(git(root, "cat-file", "-p", `:${rel}`)).toBe("../../.agents/skills/demo")
    git(root, "commit", "-q", "-m", "link")

    // a checkout with symlinks off (git's default on Windows) writes the link as a small file.
    git(root, "config", "core.symlinks", "false")
    rmSync(link, { recursive: true, force: true })
    git(root, "checkout", "--", rel)
    expect(lstatSync(link).isFile()).toBe(true)

    const r = repairProjectLinks(ref)
    expect(r.changes.map((c) => [c.name, c.what])).toEqual([["demo", "from-git"]])
    expect(lstatSync(link).isSymbolicLink()).toBe(true)
    expect(sameDir(link, path.join(root, ".agents", "skills", "demo"))).toBe(true)
    if (win) expect([r.gitSymlinks, git(root, "config", "core.symlinks")]).toEqual(["turned on", "true"])
    expect(git(root, "status", "--porcelain")).toBe("")
  },
)
