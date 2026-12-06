export type SkillScope = "global" | "project"

/** A SKILL.md folder found in a source or on disk. */
export interface SkillMeta {
  /** its name (frontmatter `name`, as the skills tool turns it into a folder name). */
  name: string
  description: string
  license: string | null
  /** metadata.internal: left out unless asked for by name. */
  internal: boolean
  /** the folder, absolute. */
  dir: string
  /** SKILL.md's path within its source, `/`-separated (the lock's skillPath). */
  path: string
}

export type SkillState = "tracked" | "modified" | "untracked" | "missing"

export interface SkillLink {
  agent: "claude" | "antigravity"
  /** the arco account whose profile it's in; null for the agent's own folder. */
  account: string | null
  path: string
  ok: boolean
}

export interface InstalledSkill {
  name: string
  description: string | null
  scope: SkillScope
  dir: string
  source: string | null
  sourceType: string | null
  ref: string | null
  commit: string | null
  /** tracked: as installed; modified: its files changed since (project skills only); untracked: no
   * lock entry (put there by hand); missing: in the lock but not on disk. */
  state: SkillState
  links: SkillLink[]
}

// ---------------------------------------------------------------- what's installed

/** the machine's skills, or one project's (with its root). */
export type ScopeRef = { claudeProfiles: { account: string; dir: string }[] } & (
  | { scope: "global"; root: null }
  | { scope: "project"; root: string }
)

// ---------------------------------------------------------------- links git can share

export type LinkKind = "symlink" | "junction"

// ---------------------------------------------------------------- lock files

export interface GlobalLockEntry {
  source: string
  sourceType: string
  sourceUrl: string
  ref?: string
  commit?: string
  skillPath?: string
  skillName?: string
  /** the skill folder's git tree id. */
  skillFolderHash: string
  installedAt: string
  updatedAt: string
  [k: string]: unknown
}

export interface ProjectLockEntry {
  source: string
  sourceUrl?: string
  ref?: string
  commit?: string
  sourceType: string
  skillPath?: string
  skillName?: string
  computedHash: string
  [k: string]: unknown
}

export interface LockShape<E> {
  version: number
  skills: Record<string, E>
  [k: string]: unknown
}

export interface LinkRepair {
  name: string
  /** linked: made; symlink: a junction made a symlink; copy: a copy of the skill made a link; from-git:
   * a link git had checked out as a file made a link again; left: not changed (see detail). */
  what: "linked" | "symlink" | "copy" | "from-git" | "left"
  detail: string | null
  /** left because it can only be a symlink, and they can't be made here. */
  needsSymlinks?: boolean
}
