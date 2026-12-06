/**
 * What `arco skills` does: look in a source, add skills from it, check installed ones for updates,
 * update them, and restore a project's skills from its skills-lock.json (a teammate's clone, a new
 * worktree), each at the commit the lock pins.
 */
import path from "node:path"
import { ArcoError } from "../protocol.ts"
import {
  discoverSkills,
  installSkill,
  linkKind,
  linkSkill,
  listSkills,
  lockEntries,
  repairProjectLinks,
  sanitizeName,
  skillHash,
  type GlobalLockEntry,
  type InstalledSkill,
  type ProjectLockEntry,
  type ScopeRef,
  type SkillMeta,
} from "./skills.ts"
import {
  auditSkill,
  fetchSource,
  latestCommit,
  parseSkillSource,
  type FetchedSource,
  type SkillAudit,
  type SkillSource,
} from "./skillsource.ts"

const listNames = (skills: { name: string }[], max = 12) =>
  skills
    .slice(0, max)
    .map((s) => s.name)
    .join(", ") + (skills.length > max ? `, and ${skills.length - max} more` : "")

export interface SourceListing {
  source: string
  commit: string | null
  skills: { name: string; description: string; path: string; internal: boolean; audit: SkillAudit | null }[]
}

/** The skills a source holds, with skills.sh's audits when asked. */
export async function inspectSource(
  spec: string,
  cwd: string,
  opts: { audits?: boolean; ref?: string | null } = {},
): Promise<SourceListing> {
  const src = parseSkillSource(spec, cwd)
  if (opts.ref) src.ref = opts.ref
  const fetched = await fetchSource(src)
  try {
    const found = discoverSkills(fetched.dir, src.subpath)
    const audits = opts.audits
      ? await Promise.all(found.map((s) => auditSkill(src.ownerRepo, s.name)))
      : found.map(() => null)
    return {
      source: src.source,
      commit: fetched.commit,
      skills: found.map((s, i) => ({
        name: s.name,
        description: s.description,
        path: s.path,
        internal: s.internal,
        audit: audits[i] ?? null,
      })),
    }
  } finally {
    fetched.cleanup()
  }
}

export interface AddResult {
  source: string
  installed: InstalledSkill[]
  skipped: { name: string; reason: string }[]
  audits: Record<string, SkillAudit>
  notes: string[]
}

/** What a project's links are when they can't be symlinks, and how to make them ones. */
export const JUNCTION_NOTE =
  "Claude Code's link is a junction: Windows Developer Mode is off, so arco can't make symlinks, and git can't share a junction. arco keeps it out of git on this machine; a teammate's clone makes its own with arco skills restore. To share real links instead: arco skills links --enable"

function failedBy(a: SkillAudit) {
  return (
    a.providers
      .filter((p) => p.status === "fail")
      .map((p) => p.provider)
      .join(", ") || "an auditor"
  )
}

/**
 * Installs skills from a source. A source with one skill installs it; with several, the caller names
 * them or asks for all. A skill an auditor failed, or one that would replace a skill from somewhere
 * else (or of the user's own), is skipped unless forced.
 */
export async function addSkills(
  ref: ScopeRef,
  p: { spec: string; cwd: string; names: string[]; all: boolean; force: boolean; ref?: string | null },
): Promise<AddResult> {
  const src = parseSkillSource(p.spec, p.cwd)
  if (p.ref) src.ref = p.ref
  const want = [...src.skills, ...p.names].map(sanitizeName)
  const fetched = await fetchSource(src)
  try {
    const found = discoverSkills(fetched.dir, src.subpath)
    if (!found.length)
      throw new ArcoError("no_skills", `${src.source} has no skills (no SKILL.md with a name and a description).`)
    let chosen: SkillMeta[]
    if (want.length) {
      const missing = want.filter((w) => !found.some((s) => s.name === w))
      if (missing.length)
        throw new ArcoError(
          "not_found",
          `${src.source} has no skill ${missing.join(", ")}. It has: ${listNames(found)}.`,
          `arco skills add ${p.spec} --list`,
        )
      chosen = found.filter((s) => want.includes(s.name))
    } else {
      const visible = found.filter((s) => !s.internal)
      if (visible.length > 1 && !p.all) {
        throw new ArcoError(
          "choose_skills",
          `${src.source} has ${visible.length} skills: ${listNames(visible)}. Name the ones you want with --skill, or take them all with --all.`,
          `arco skills add ${p.spec} --skill ${visible[0]!.name}`,
        )
      }
      chosen = visible
    }
    const audits: Record<string, SkillAudit> = {}
    await Promise.all(chosen.map(async (s) => void (audits[s.name] = await auditSkill(src.ownerRepo, s.name))))
    const existing = new Map(listSkills(ref).map((s) => [s.name, s]))
    const installed: InstalledSkill[] = []
    const skipped: AddResult["skipped"] = []
    for (const s of chosen) {
      const audit = audits[s.name]!
      if (audit.status === "fail" && !p.force) {
        skipped.push({
          name: s.name,
          reason: `failed a security audit (${failedBy(audit)}); --force installs it anyway`,
        })
        continue
      }
      const prev = existing.get(s.name)
      if (prev && !p.force && prev.state !== "missing" && (prev.state === "untracked" || prev.source !== src.source)) {
        skipped.push({
          name: s.name,
          reason:
            prev.state === "untracked"
              ? "a skill of that name is already there, not from a source; --force replaces it"
              : `already installed from ${prev.source}; --force replaces it`,
        })
        continue
      }
      installed.push(
        await installSkill(ref, s, {
          source: src.source,
          sourceType: src.type,
          sourceUrl: src.url,
          ref: src.ref,
          commit: fetched.commit,
          treeId: await fetched.treeId(s.dir),
        }),
      )
    }
    const notes =
      ref.scope === "project" && installed.length && process.platform === "win32" && linkKind() === "junction"
        ? [JUNCTION_NOTE]
        : []
    return { source: src.source, installed, skipped, audits, notes }
  } finally {
    fetched.cleanup()
  }
}

/** The source an installed skill came from, as its lock entry says. */
function sourceOf(ref: ScopeRef, e: GlobalLockEntry | ProjectLockEntry): SkillSource {
  if (e.sourceType === "local") {
    const p = ref.scope === "project" && !path.isAbsolute(e.source) ? path.resolve(ref.root!, e.source) : e.source
    return { type: "local", source: p, url: p, ref: null, subpath: null, skills: [], ownerRepo: null }
  }
  if (e.sourceType === "github") {
    const s = parseSkillSource(e.source, ref.root ?? process.cwd())
    return { ...s, ref: e.ref ?? null, skills: [] }
  }
  const url = (e.sourceUrl as string | undefined) ?? e.source
  return { type: "git", source: e.source, url, ref: e.ref ?? null, subpath: null, skills: [], ownerRepo: null }
}

export interface SkillUpdate {
  name: string
  scope: ScopeRef["scope"]
  source: string
  current: string | null
  latest: string | null
  /** current; update (a newer version); modified (changed here: updating would undo that); unknown. */
  status: "current" | "update" | "modified" | "unknown"
  note: string | null
}

const skillDirIn = (fetched: FetchedSource, skillPath: string | undefined) =>
  skillPath ? path.join(fetched.dir, ...path.posix.dirname(skillPath).split("/")) : null

/** Whether each installed skill has a newer version at its source. */
export async function checkSkills(ref: ScopeRef, names: string[] = []): Promise<SkillUpdate[]> {
  return (await planUpdates(ref, names)).map((u) => u.update)
}

interface Planned {
  update: SkillUpdate
  entry: GlobalLockEntry | ProjectLockEntry
  src: SkillSource
}

async function planUpdates(ref: ScopeRef, names: string[]): Promise<Planned[]> {
  const entries = lockEntries(ref)
  const states = new Map(listSkills(ref).map((s) => [s.name, s.state]))
  const pick = Object.entries(entries).filter(([n]) => !names.length || names.includes(n))
  const missing = names.filter((n) => !entries[n])
  if (missing.length)
    throw new ArcoError(
      "not_found",
      `${missing.join(", ")} ${missing.length > 1 ? "aren't" : "isn't"} installed from a source here.`,
      ref.scope === "global" ? "arco skills ls --global" : "arco skills ls",
    )
  // One fetch per source and ref.
  const groups = new Map<string, [string, GlobalLockEntry | ProjectLockEntry][]>()
  for (const [n, e] of pick) {
    const key = `${e.sourceType} ${e.source} ${e.ref ?? ""}`
    groups.set(key, [...(groups.get(key) ?? []), [n, e]])
  }
  const out: Planned[] = []
  for (const group of groups.values()) {
    const src = sourceOf(ref, group[0]![1])
    const base = (
      n: string,
      e: GlobalLockEntry | ProjectLockEntry,
      status: SkillUpdate["status"],
      latest: string | null,
      note: string | null,
    ): Planned => ({
      update: { name: n, scope: ref.scope, source: e.source, current: e.commit ?? null, latest, status, note },
      entry: e,
      src,
    })
    const latest = src.type === "local" ? null : await latestCommit(src)
    if (src.type !== "local" && !latest) {
      for (const [n, e] of group) out.push(base(n, e, "unknown", null, `couldn't reach ${src.source}`))
      continue
    }
    if (latest && group.every(([, e]) => e.commit === latest)) {
      for (const [n, e] of group)
        out.push(base(n, e, states.get(n) === "modified" ? "modified" : "current", latest, null))
      continue
    }
    let fetched: FetchedSource
    try {
      fetched = await fetchSource(src)
    } catch (e) {
      for (const [n, en] of group) out.push(base(n, en, "unknown", latest, (e as Error).message))
      continue
    }
    try {
      for (const [n, e] of group) {
        const dir =
          src.type === "local"
            ? (discoverSkills(fetched.dir).find((s) => s.name === n)?.dir ?? null)
            : skillDirIn(fetched, e.skillPath)
        if (!dir) {
          out.push(base(n, e, "unknown", latest, "the source no longer has it"))
          continue
        }
        let changed: boolean
        if ("computedHash" in e && typeof e.computedHash === "string")
          changed = !e.computedHash || skillHash(dir) !== e.computedHash
        else {
          const tree = await fetched.treeId(dir)
          changed = !(e as GlobalLockEntry).skillFolderHash || tree !== (e as GlobalLockEntry).skillFolderHash
        }
        const status = states.get(n) === "modified" ? "modified" : changed ? "update" : "current"
        out.push(
          base(n, e, status, fetched.commit, status === "modified" ? "changed here since it was installed" : null),
        )
      }
    } finally {
      fetched.cleanup()
    }
  }
  return out.sort((a, b) => a.update.name.localeCompare(b.update.name))
}

/**
 * Updates skills with a newer version at their source (all, or the ones named). One changed here
 * is left as it is unless forced.
 */
export async function updateSkills(
  ref: ScopeRef,
  names: string[],
  force: boolean,
): Promise<{ updated: InstalledSkill[]; skipped: { name: string; reason: string }[] }> {
  const plan = (await planUpdates(ref, names)).filter(
    (p) => p.update.status === "update" || (force && p.update.status === "modified"),
  )
  const skipped = (await checkSkillsCache(ref, names, plan))
    .filter((u) => u.status === "modified" && !force)
    .map((u) => ({ name: u.name, reason: "changed here since it was installed; --force replaces it" }))
  const updated: InstalledSkill[] = []
  await reinstall(ref, plan, null, updated)
  return { updated, skipped }
}

// The modified ones checkSkills reported, without fetching again.
async function checkSkillsCache(ref: ScopeRef, names: string[], plan: Planned[]): Promise<SkillUpdate[]> {
  const planned = new Set(plan.map((p) => p.update.name))
  return listSkills(ref)
    .filter((s) => s.state === "modified" && !planned.has(s.name) && (!names.length || names.includes(s.name)))
    .map((s) => ({
      name: s.name,
      scope: ref.scope,
      source: s.source ?? "",
      current: s.commit,
      latest: null,
      status: "modified" as const,
      note: null,
    }))
}

/** Installs each planned skill again from its source: at its latest commit, or at `pin` per skill. */
async function reinstall(
  ref: ScopeRef,
  plan: Planned[],
  pin: ((name: string) => string | null) | null,
  out: InstalledSkill[],
) {
  const groups = new Map<string, Planned[]>()
  for (const p of plan) {
    const key = `${p.entry.sourceType} ${p.entry.source} ${p.entry.ref ?? ""} ${pin?.(p.update.name) ?? ""}`
    groups.set(key, [...(groups.get(key) ?? []), p])
  }
  for (const group of groups.values()) {
    const first = group[0]!
    const fetched = await fetchSource(first.src, pin?.(first.update.name) ?? null)
    try {
      const all = discoverSkills(fetched.dir)
      for (const p of group) {
        const want =
          p.src.type === "local"
            ? all.find((s) => s.name === p.update.name)
            : all.find((s) => s.path === p.entry.skillPath)
        if (!want) continue
        // Installed under the name it has here, even if the source renamed it.
        const meta = { ...want, name: p.update.name }
        out.push(
          await installSkill(ref, meta, {
            source: p.src.source,
            sourceType: p.src.type,
            sourceUrl: p.src.url,
            ref: p.src.ref,
            commit: fetched.commit,
            treeId: await fetched.treeId(want.dir),
          }),
        )
      }
    } finally {
      fetched.cleanup()
    }
  }
}

/**
 * Brings a project's skills in line with its skills-lock.json, as a teammate's clone or a new
 * worktree needs: each missing one installed at the commit the lock pins (one changed here only
 * when forced), and every skill's links made.
 */
export async function restoreSkills(
  ref: ScopeRef,
  force: boolean,
): Promise<{
  restored: string[]
  linked: number
  problems: { name: string; reason: string }[]
  links: ReturnType<typeof repairProjectLinks> | null
}> {
  const entries = lockEntries(ref)
  const states = new Map(listSkills(ref).map((s) => [s.name, s.state]))
  const plan: Planned[] = []
  for (const [n, e] of Object.entries(entries)) {
    const st = states.get(n)
    if (st === "missing" || (st === "modified" && force)) {
      plan.push({
        update: {
          name: n,
          scope: ref.scope,
          source: e.source,
          current: e.commit ?? null,
          latest: null,
          status: "update",
          note: null,
        },
        entry: e,
        src: sourceOf(ref, e),
      })
    }
  }
  const restored: InstalledSkill[] = []
  const problems: { name: string; reason: string }[] = []
  try {
    await reinstall(ref, plan, (n) => (entries[n]?.commit as string | undefined) ?? null, restored)
  } catch (e) {
    problems.push({ name: plan.map((p) => p.update.name).join(", "), reason: (e as Error).message })
  }
  for (const p of plan)
    if (!restored.some((r) => r.name === p.update.name) && !problems.length)
      problems.push({ name: p.update.name, reason: "its source no longer has it" })
  for (const [n, st] of states)
    if (st === "modified" && !force)
      problems.push({ name: n, reason: "changed here since it was installed; --force restores the locked version" })
  // A project's links are put right too: missing, broken, junctions, committed copies (repairProjectLinks).
  const links = ref.scope === "project" ? repairProjectLinks(ref) : null
  // One that needs symlinks isn't a failure of restore's: arco skills links says how to get them.
  for (const c of links?.changes ?? [])
    if (c.what === "left" && c.detail && !c.needsSymlinks) problems.push({ name: c.name, reason: c.detail })
  let linked = 0
  for (const s of listSkills(ref)) {
    if (s.state === "missing") continue
    if (linkSkill(ref, s.name).every((l) => l.ok)) linked++
  }
  return { restored: restored.map((r) => r.name), linked, problems, links }
}
