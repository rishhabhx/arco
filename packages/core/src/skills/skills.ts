/**
 * agent Skills (SKILL.md folders, agentskills.io) for every agent, machine-wide and per project, laid
 * out and locked the way the `skills` tool behind skills.sh does it, so both manage the same installs:
 *
 *   global   ~/.agents/skills/<name>                  read by Codex, OpenCode, Gemini CLI, fx, Grok
 *            ~/.claude/skills/<name>        → link   Claude Code, and each of arco's Claude accounts
 *            ~/.gemini/config/skills/<name> → link   Antigravity (it doesn't read ~/.agents globally)
 *            ~/.agents/.skill-lock.json              where each came from ($XDG_STATE_HOME/skills/)
 *   project  <root>/.agents/skills/<name>             committed; Codex, OpenCode, Gemini, agy, fx
 *            <root>/.claude/skills/<name>   → link   Claude Code (Grok reads Claude's folders too)
 *            <root>/skills-lock.json                 committed: source, commit and content hash
 *
 * links are junctions on Windows and relative symlinks elsewhere; only links arco or the skills tool
 * would make are ever replaced or removed, never a folder of the user's own. fetching, the security
 * audits and the sources themselves are in skillsource.ts.
 */
import path from "node:path"
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, unlinkSync, copyFileSync } from "node:fs"
import { ArcoError } from "../protocol.ts"
import type {
  SkillMeta,
  SkillState,
  SkillLink,
  InstalledSkill,
  ScopeRef,
  LinkKind,
  GlobalLockEntry,
  ProjectLockEntry,
  LinkRepair,
} from "./skill-model.ts"
import { globalSkillsDir, globalLockPath, projectLockPath, projectSkillsDir, linkTargets } from "./locations.ts"
import { readSkill } from "./skillmd.ts"
import { skillHash, isPartialCopy, copySkill, readLock, updateLock } from "./lockfile.ts"
import {
  lstatOrNull,
  samePath,
  linkKind,
  isShareableLink,
  makeLink,
  gitIn,
  keepOutOfGit,
  removeLink,
  linkState,
} from "./links.ts"
export type {
  SkillScope,
  SkillMeta,
  SkillState,
  SkillLink,
  InstalledSkill,
  ScopeRef,
  LinkKind,
  GlobalLockEntry,
  ProjectLockEntry,
  LinkRepair,
} from "./skill-model.ts"
export {
  agentsDir,
  globalSkillsDir,
  globalLockPath,
  projectLockPath,
  projectSkillsDir,
  claudeHome,
  linkTargets,
} from "./locations.ts"
export { sanitizeName, cleanText, parseFrontmatter, readSkill, discoverSkills } from "./skillmd.ts"
export { skillHash, copySkill, readLock, updateLock } from "./lockfile.ts"
export { linkKind, developerMode, openDeveloperSettings, makeLink, keepOutOfGit, removeLink } from "./links.ts"

export function skillsDirOf(ref: ScopeRef): string {
  if (ref.scope === "global") return globalSkillsDir()
  if (!ref.root)
    throw new ArcoError(
      "not_in_project",
      "Not in a project: project skills go in a repository's .agents/skills.",
      "arco skills ls --global",
    )
  return projectSkillsDir(ref.root)
}

function lockOf(ref: ScopeRef) {
  return ref.scope === "global"
    ? readLock<GlobalLockEntry>(globalLockPath(), 3)
    : readLock<ProjectLockEntry>(projectLockPath(ref.root!), 2)
}

export function listSkills(ref: ScopeRef): InstalledSkill[] {
  const dir = skillsDirOf(ref)
  const lock = lockOf(ref)
  const names = new Set<string>(Object.keys(lock.skills))
  if (existsSync(dir))
    for (const e of readdirSync(dir, { withFileTypes: true }))
      if ((e.isDirectory() || e.isSymbolicLink()) && !isPartialCopy(e.name)) names.add(e.name)
  const targets = linkTargets(ref.scope, ref.root, ref.claudeProfiles)
  const out: InstalledSkill[] = []
  for (const name of [...names].sort()) {
    const sdir = path.join(dir, name)
    const entry = lock.skills[name] as (GlobalLockEntry & ProjectLockEntry) | undefined
    const here = existsSync(path.join(sdir, "SKILL.md"))
    if (!entry && !here) continue
    const meta = here ? readSkill(sdir, dir) : null
    let state: SkillState = !entry ? "untracked" : !here ? "missing" : "tracked"
    if (state === "tracked" && ref.scope === "project") {
      const want = entry!.computedHash
      if (!want || skillHash(sdir) !== want) state = "modified"
    }
    out.push({
      name,
      description: meta?.description ?? null,
      scope: ref.scope,
      dir: sdir,
      source: entry?.source ?? null,
      sourceType: entry?.sourceType ?? null,
      ref: entry?.ref ?? null,
      commit: entry?.commit ?? null,
      state,
      links: targets.map((t) => ({
        agent: t.agent,
        account: t.account,
        path: path.join(t.dir, name),
        ok: linkState(path.join(t.dir, name), sdir),
      })),
    })
  }
  return out
}

/**
 * makes the links a skill should have; returns them with how each went. a project's are made to be
 * shared through git: a relative symlink where it can be, else a junction kept out of git here.
 */
export function linkSkill(ref: ScopeRef, name: string): SkillLink[] {
  const sdir = path.join(skillsDirOf(ref), name)
  const shared = ref.scope === "project" && process.platform === "win32"
  const kind = shared ? linkKind() : null
  return linkTargets(ref.scope, ref.root, ref.claudeProfiles).map((t) => {
    const link = path.join(t.dir, name)
    // on Windows a project's junction becomes a symlink once symlinks can be made.
    const right = linkState(link, sdir) && (!shared || kind === "junction" || isShareableLink(link))
    const r = right ? { ok: true } : makeLink(sdir, link, { shared: ref.scope === "project" })
    if (shared && r.ok) keepOutOfGit(ref.root!, path.relative(ref.root!, link), !isShareableLink(link))
    return { agent: t.agent, account: t.account, path: link, ok: r.ok }
  })
}

/**
 * puts each of a project's skill links right, as a clone or another tool can leave them: missing,
 * broken, a junction where a symlink can be made now, a committed copy of the skill (the same files)
 * instead of a link, or a symlink git checked out as a small file (core.symlinks off). on Windows
 * with symlinks, git is set to check symlinks out as symlinks in this repository.
 */
export function repairProjectLinks(ref: ScopeRef): {
  kind: LinkKind
  changes: LinkRepair[]
  gitSymlinks: "on" | "turned on" | null
} {
  const kind = linkKind()
  const changes: LinkRepair[] = []
  let gitSymlinks: "on" | "turned on" | null = null
  const root = ref.root!
  if (process.platform === "win32" && kind === "symlink") {
    const cur = gitIn(root, ["config", "--get", "core.symlinks"])
    if (cur.out === "true") gitSymlinks = "on"
    else if (gitIn(root, ["config", "core.symlinks", "true"]).ok) gitSymlinks = "turned on"
  }
  const dir = skillsDirOf(ref)
  const claude = linkTargets("project", root, []).find((t) => t.agent === "claude")
  if (!claude || !existsSync(dir)) return { kind, changes, gitSymlinks }
  for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  )) {
    const sdir = path.join(dir, e.name)
    if (isPartialCopy(e.name) || !existsSync(path.join(sdir, "SKILL.md"))) continue
    const link = path.join(claude.dir, e.name)
    const rel = path.relative(root, link).split(path.sep).join("/")
    const st = lstatOrNull(link)
    const before = st?.isSymbolicLink()
      ? linkState(link, sdir)
        ? isShareableLink(link)
          ? "shareable"
          : "junction"
        : "broken"
      : st?.isDirectory()
        ? "folder"
        : st
          ? "file"
          : "none"
    if (before === "folder") {
      if (!existsSync(path.join(link, "SKILL.md")) || skillHash(link) !== skillHash(sdir)) {
        changes.push({
          name: e.name,
          what: "left",
          detail: `${rel} is a folder that differs from .agents/skills/${e.name}; arco left it alone`,
        })
        continue
      }
      rmSync(link, { recursive: true, force: true })
    } else if (before === "file") {
      let text = ""
      try {
        text = readFileSync(link, "utf8").trim()
      } catch {}
      if (!text || !samePath(path.resolve(path.dirname(link), text), sdir)) {
        changes.push({ name: e.name, what: "left", detail: `${rel} is a file of its own; arco left it alone` })
        continue
      }
      if (kind === "junction") {
        changes.push({
          name: e.name,
          what: "left",
          detail: `${rel} came from git as a symlink, which needs Windows Developer Mode here (arco's sessions still give Claude the skill)`,
          needsSymlinks: true,
        })
        continue
      }
      // Git checks the link out again, now as one, when the file is as git left it.
      if (
        gitIn(root, ["diff", "--quiet", "--", rel]).ok &&
        gitIn(root, ["checkout", "--", rel]).ok &&
        isShareableLink(link)
      ) {
        changes.push({ name: e.name, what: "from-git", detail: null })
        continue
      }
      rmSync(link, { force: true })
    }
    const linked = linkSkill(ref, e.name).find((l) => l.agent === "claude")
    const what: LinkRepair["what"] =
      before === "folder" ? "copy" : before === "file" ? "from-git" : before === "junction" ? "symlink" : "linked"
    if (!linked?.ok) changes.push({ name: e.name, what: "left", detail: `couldn't link ${rel}` })
    else if (before !== "shareable" && !(before === "junction" && kind === "junction"))
      changes.push({ name: e.name, what, detail: null })
  }
  return { kind, changes, gitSymlinks }
}

/** installs one skill folder under `name` and records where it came from. */
export async function installSkill(
  ref: ScopeRef,
  skill: SkillMeta,
  from: {
    source: string
    sourceType: string
    sourceUrl: string
    ref: string | null
    commit: string | null
    treeId: string | null
  },
): Promise<InstalledSkill> {
  const dir = skillsDirOf(ref)
  const dest = path.join(dir, skill.name)
  mkdirSync(dir, { recursive: true })
  await copySkill(skill.dir, dest)
  const common = {
    source: from.source,
    sourceType: from.sourceType,
    ...(from.ref ? { ref: from.ref } : {}),
    ...(from.commit ? { commit: from.commit } : {}),
    ...(from.sourceType !== "local" ? { skillPath: skill.path } : {}),
  }
  if (ref.scope === "global") {
    await updateLock<GlobalLockEntry, void>(globalLockPath(), 3, (lock) => {
      const now = new Date().toISOString()
      lock.skills[skill.name] = {
        ...common,
        sourceUrl: from.sourceUrl,
        skillFolderHash: from.treeId ?? "",
        installedAt: lock.skills[skill.name]?.installedAt ?? now,
        updatedAt: now,
      }
    })
  } else {
    // a github source is its owner/repo; the URL is kept only for other git hosts.
    const sourceUrl = from.sourceType === "git" ? { sourceUrl: from.sourceUrl } : {}
    const source = from.sourceType === "local" ? portableLocal(from.source, ref.root!) : from.source
    await updateLock<ProjectLockEntry, void>(projectLockPath(ref.root!), 2, (lock) => {
      lock.skills[skill.name] = { ...common, source, ...sourceUrl, computedHash: skillHash(dest) }
    })
  }
  linkSkill(ref, skill.name)
  return listSkills(ref).find((s) => s.name === skill.name)!
}

/** a local source as the project lock keeps it: relative to the project, `/`-separated. */
function portableLocal(source: string, root: string): string {
  const rel = path.relative(root, path.resolve(source))
  if (path.isAbsolute(rel)) return path.resolve(source).split(path.sep).join("/")
  const p = rel.split(path.sep).join("/")
  return !p ? "." : p === ".." || p.startsWith("../") ? p : `./${p}`
}

/** removes a skill: its folder, its links and its lock entry. */
export async function removeSkill(ref: ScopeRef, name: string): Promise<{ removed: boolean; links: number }> {
  const dir = skillsDirOf(ref)
  const sdir = path.join(dir, path.basename(name))
  let links = 0
  for (const t of linkTargets(ref.scope, ref.root, ref.claudeProfiles)) {
    const link = path.join(t.dir, name)
    if (removeLink(link, sdir)) links++
    if (ref.scope === "project" && process.platform === "win32" && !lstatOrNull(link))
      keepOutOfGit(ref.root!, path.relative(ref.root!, link), false)
  }
  const st = lstatOrNull(sdir)
  if (st?.isSymbolicLink()) unlinkSync(sdir)
  else if (st) rmSync(sdir, { recursive: true, force: true })
  const file = ref.scope === "global" ? globalLockPath() : projectLockPath(ref.root!)
  let inLock = false
  if (existsSync(file)) {
    inLock = await updateLock<unknown, boolean>(file, ref.scope === "global" ? 3 : 2, (lock) => {
      if (!Object.hasOwn(lock.skills, name)) return false
      delete lock.skills[name]
      return true
    })
  }
  return { removed: Boolean(st) || inLock, links }
}

/**
 * links each of the machine's skills into a Claude profile folder (an arco account's) that lacks it:
 * one added since by another tool, or a profile made since.
 */
export function linkGlobalSkillsInto(profileDir: string): number {
  const dir = globalSkillsDir()
  if (!existsSync(dir)) return 0
  let made = 0
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const sdir = path.join(dir, e.name)
    if (isPartialCopy(e.name) || !existsSync(path.join(sdir, "SKILL.md"))) continue
    const link = path.join(profileDir, "skills", e.name)
    if (lstatOrNull(link)) continue
    if (makeLink(sdir, link).ok) made++
  }
  return made
}

/** copies a skills folder's own skills (not links to shared ones) into a new profile. */
export function copyOwnSkills(from: string, to: string) {
  if (!existsSync(from)) return
  for (const e of readdirSync(from, { withFileTypes: true })) {
    if (!e.isDirectory() || e.isSymbolicLink()) continue
    copySkillTree(path.join(from, e.name), path.join(to, e.name))
  }
}

function copySkillTree(src: string, dest: string) {
  mkdirSync(dest, { recursive: true })
  for (const e of readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name)
    if (e.isDirectory()) copySkillTree(s, path.join(dest, e.name))
    else if (e.isFile()) copyFileSync(s, path.join(dest, e.name))
  }
}

export function lockEntries(ref: ScopeRef): Record<string, GlobalLockEntry | ProjectLockEntry> {
  return lockOf(ref).skills
}
