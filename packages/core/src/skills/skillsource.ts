/**
 * Where skills come from, and whether they're safe to install.
 *
 * A source is a GitHub repository (owner/repo, a github.com URL, or a skills.sh page), any git URL, or
 * a local folder. It's fetched with git, a shallow clone into arco's cache, so a private repository
 * works with the user's own git credentials. ARCO_GITHUB_ORIGIN points owner/repo somewhere else
 * (tests use a folder of local repositories).
 *
 * Before a GitHub skill is installed, skills.sh's security audits for it are read (the public audit
 * endpoint; nothing about the user is sent). A skill any auditor failed isn't installed unless
 * forced; a skill nobody audited, or audits that can't be reached, are reported as unknown.
 */
import path from "node:path"
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs"
import { ArcoError } from "../protocol.ts"
import { paths } from "../platform/paths.ts"
import * as G from "../git/git.ts"

export interface SkillSource {
  type: "github" | "git" | "local"
  /** As the lock keeps it: owner/repo, the git URL, or the folder. */
  source: string
  /** What git clones (the folder itself for a local source). */
  url: string
  ref: string | null
  /** A folder within the source to look in. */
  subpath: string | null
  /** Skills named by the source itself (a skills.sh page, owner/repo/skill). */
  skills: string[]
  /** owner/repo, for GitHub sources. */
  ownerRepo: string | null
}

function githubUrl(ownerRepo: string) {
  const origin = (process.env.ARCO_GITHUB_ORIGIN || "https://github.com").replace(/\/+$/, "")
  return `${origin}/${ownerRepo}.git`
}

function github(owner: string, repo: string, extra: Partial<SkillSource> = {}): SkillSource {
  const ownerRepo = `${owner}/${repo.replace(/\.git$/, "")}`
  return {
    type: "github",
    source: ownerRepo,
    url: githubUrl(ownerRepo),
    ref: null,
    subpath: null,
    skills: [],
    ownerRepo,
    ...extra,
  }
}

const SEGMENT = /^[A-Za-z0-9_.-]+$/

/**
 * owner/repo[#ref], owner/repo/skill, https://github.com/owner/repo[/tree/<ref>/<path>],
 * https://skills.sh/owner/repo/skill, any other git URL, or a local folder.
 */
export function parseSkillSource(spec: string, cwd: string): SkillSource {
  const s = spec.trim()
  if (!s) throw new ArcoError("invalid_arguments", "No source given.", "arco skills add <owner/repo>")
  const local = path.resolve(cwd, s)
  const looksLocal =
    s.startsWith(".") || s.startsWith("/") || s.startsWith("~") || /^[A-Za-z]:[\\/]/.test(s) || s.startsWith("\\\\")
  if (looksLocal || (existsSync(local) && statSync(local).isDirectory())) {
    if (!existsSync(local)) throw new ArcoError("not_found", `No folder ${local}.`)
    return { type: "local", source: local, url: local, ref: null, subpath: null, skills: [], ownerRepo: null }
  }
  const [base, hashRef] = s.split("#", 2) as [string, string | undefined]
  let m = /^https?:\/\/(?:www\.)?skills\.sh\/([^/]+)\/([^/]+)\/([^/?#]+)/.exec(base)
  if (m) return github(m[1]!, m[2]!, { skills: [decodeURIComponent(m[3]!)] })
  m = /^https?:\/\/(?:www\.)?github\.com\/([^/]+)\/([^/?#]+?)(?:\.git)?(?:\/tree\/([^/]+)(?:\/(.+?))?)?\/?$/.exec(base)
  if (m)
    return github(m[1]!, m[2]!, {
      ref: hashRef ?? (m[3] ? decodeURIComponent(m[3]) : null),
      subpath: m[4] ? decodeURIComponent(m[4]) : null,
    })
  if (/^(https?|ssh|git|file):\/\/|^[^@\s]+@[^:\s]+:/.test(base)) {
    return { type: "git", source: base, url: base, ref: hashRef ?? null, subpath: null, skills: [], ownerRepo: null }
  }
  const parts = base.split("/")
  if ((parts.length === 2 || parts.length === 3) && parts.every((p) => SEGMENT.test(p))) {
    return github(parts[0]!, parts[1]!, { ref: hashRef ?? null, skills: parts[2] ? [parts[2]] : [] })
  }
  throw new ArcoError(
    "invalid_arguments",
    `Can't tell where ${spec} is: give owner/repo, a git URL or a folder.`,
    "arco skills add anthropics/skills",
  )
}

export interface FetchedSource {
  dir: string
  commit: string | null
  /** The skill folder's git tree id, by its path in the source. */
  treeId(skillDir: string): Promise<string | null>
  cleanup(): void
}

/** A shallow clone of the source (at `commit` when given), or the local folder itself. */
export async function fetchSource(src: SkillSource, commit: string | null = null): Promise<FetchedSource> {
  // A folder may have changes nobody committed: its files are what's installed, with no commit.
  if (src.type === "local") return { dir: src.url, commit: null, treeId: async () => null, cleanup: () => {} }
  const cache = path.join(paths.home, "cache")
  mkdirSync(cache, { recursive: true })
  const tmp = mkdtempSync(path.join(cache, "skill-src-"))
  const dir = path.join(tmp, "repo")
  const cleanup = () => rmSync(tmp, { recursive: true, force: true })
  try {
    // Deep folders (a few collections nest skills far down) pass Windows' 260-character path limit.
    const args = [
      "clone",
      "--quiet",
      "--config",
      "core.longpaths=true",
      "--depth",
      "1",
      ...(src.ref ? ["--branch", src.ref] : []),
      src.url,
      dir,
    ]
    const r = await G.git(args, { cwd: tmp, allowFail: true })
    if (r.code !== 0) {
      const why = r.stderr.trim().split("\n").pop() ?? `exit ${r.code}`
      throw new ArcoError("fetch_failed", `Couldn't fetch ${src.source}: ${why}`)
    }
    if (commit) {
      const f = await G.git(["fetch", "--quiet", "--depth", "1", "origin", commit], { cwd: dir, allowFail: true })
      if (f.code !== 0)
        throw new ArcoError(
          "fetch_failed",
          `Couldn't fetch ${src.source} at ${commit.slice(0, 12)}: ${f.stderr.trim().split("\n").pop()}`,
        )
      await G.git(["checkout", "--quiet", commit], { cwd: dir })
    }
    const head = (await G.git(["rev-parse", "HEAD"], { cwd: dir })).stdout.trim()
    return { dir, commit: head, treeId: async (d) => treeIdAt(dir, path.relative(dir, d)), cleanup }
  } catch (e) {
    cleanup()
    throw e
  }
}

async function treeIdAt(repo: string, rel: string): Promise<string | null> {
  const spec = `HEAD:${rel.split(path.sep).join("/")}`
  const r = await G.git(["rev-parse", spec], { cwd: repo, allowFail: true })
  return r.code === 0 ? r.stdout.trim() || null : null
}

/** The newest commit of a source's ref, without fetching it; null when it can't be read. */
export async function latestCommit(src: SkillSource): Promise<string | null> {
  if (src.type === "local") return null
  const r = await G.git(["ls-remote", src.url, src.ref ?? "HEAD"], { cwd: paths.home, allowFail: true })
  if (r.code !== 0) return null
  const lines = r.stdout.trim().split("\n").filter(Boolean)
  // A tag's peeled commit (refs/tags/x^{}) is the one checked out.
  const line = lines.find((l) => l.endsWith("^{}")) ?? lines[0]
  return line?.split(/\s+/)[0] ?? null
}

// ---------------------------------------------------------------- security audits

export type AuditStatus = "pass" | "warn" | "fail" | "unknown"

export interface SkillAudit {
  status: AuditStatus
  /** Each auditor's verdict, as skills.sh reports it; empty when nobody audited it or it couldn't be read. */
  providers: { provider: string; status: string; risk: string | null; summary: string | null }[]
  /** Why the status is unknown. */
  note: string | null
}

function skillsShOrigin() {
  return (process.env.ARCO_SKILLS_SH_ORIGIN || "https://skills.sh").replace(/\/+$/, "")
}

const RANK: Record<string, number> = { pass: 0, warn: 1, fail: 2 }

/** skills.sh's security audits for one GitHub skill. */
export async function auditSkill(ownerRepo: string | null, skill: string, timeoutMs = 6000): Promise<SkillAudit> {
  if (!ownerRepo) return { status: "unknown", providers: [], note: "only skills from GitHub are audited" }
  try {
    const res = await fetch(`${skillsShOrigin()}/api/v1/skills/audit/${ownerRepo}/${encodeURIComponent(skill)}`, {
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (res.status === 404) return { status: "unknown", providers: [], note: "skills.sh hasn't audited it" }
    if (!res.ok) return { status: "unknown", providers: [], note: `skills.sh answered ${res.status}` }
    const body: any = await res.json()
    const audits: any[] = Array.isArray(body?.audits) ? body.audits : []
    const providers = audits.map((a) => ({
      provider: String(a.provider ?? a.slug ?? "auditor"),
      status: String(a.status ?? "unknown"),
      risk: a.riskLevel == null ? null : String(a.riskLevel),
      summary: typeof a.summary === "string" ? a.summary.slice(0, 300) : null,
    }))
    const known = providers.filter((p) => p.status in RANK)
    if (!known.length) return { status: "unknown", providers, note: "skills.sh hasn't audited it" }
    const worst = known.reduce((w, p) => (RANK[p.status]! > RANK[w]! ? p.status : w), "pass")
    return { status: worst as AuditStatus, providers, note: null }
  } catch (e) {
    return {
      status: "unknown",
      providers: [],
      note: `couldn't reach skills.sh (${(e as Error).name === "TimeoutError" ? "timed out" : (e as Error).message})`,
    }
  }
}
