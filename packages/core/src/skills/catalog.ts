/**
 * skill catalogs: repositories of skills arco reads to find good ones, the official collections of
 * the companies that build the technology and any the user adds ([skills] catalogs in config.toml).
 *
 * each catalog is read with a sparse git fetch of only its SKILL.md files, and read again only when
 * its newest commit changed (git ls-remote). the index (~/.arco/skills/index.json) keeps every skill
 * found with when it first appeared, so a refresh can say what's new. a search covers the index and
 * skills.sh's own search (the public endpoint its tool uses), which adds how often each skill is
 * installed; a number skills.sh doesn't give stays unknown.
 */
import path from "node:path"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { renameRetryingSync } from "../platform/fsretry.ts"
import { paths } from "../platform/paths.ts"
import { loadUserConfig } from "../platform/config.ts"
import { discoverSkills } from "./skills.ts"
import { latestCommit, parseSkillSource, type SkillSource } from "./skillsource.ts"
import * as G from "../git/git.ts"

/** the official collections, by the companies behind each technology. */
export const OFFICIAL_CATALOGS: { source: string; owner: string }[] = [
  { source: "anthropics/skills", owner: "Anthropic" },
  { source: "openai/skills", owner: "OpenAI" },
  { source: "vercel-labs/agent-skills", owner: "Vercel" },
  { source: "google/skills", owner: "Google" },
  { source: "google-gemini/gemini-skills", owner: "Google" },
  { source: "google-labs-code/stitch-skills", owner: "Google" },
  { source: "GoogleChrome/modern-web-guidance", owner: "Chrome" },
  { source: "firebase/agent-skills", owner: "Firebase" },
  { source: "flutter/agent-plugins", owner: "Flutter" },
  { source: "microsoft/skills", owner: "Microsoft" },
  { source: "microsoft/azure-skills", owner: "Microsoft" },
  { source: "aws/agent-toolkit-for-aws", owner: "AWS" },
  { source: "cloudflare/skills", owner: "Cloudflare" },
  { source: "supabase/agent-skills", owner: "Supabase" },
  { source: "stripe/ai", owner: "Stripe" },
  { source: "expo/skills", owner: "Expo" },
  { source: "remotion-dev/skills", owner: "Remotion" },
  { source: "huggingface/skills", owner: "Hugging Face" },
  { source: "NVIDIA/skills", owner: "NVIDIA" },
]

export interface CatalogInfo {
  source: string
  official: boolean
  owner: string | null
  commit: string | null
  indexedAt: number | null
  count: number
  error: string | null
}

export interface IndexedSkill {
  name: string
  description: string
  source: string
  path: string
  official: boolean
  /** when a refresh first found it; null for what the first reading found. */
  firstSeenAt: number | null
}

export interface CatalogIndex {
  version: 1
  refreshedAt: number | null
  /** when the user last looked at what's new. */
  seenAt: number | null
  catalogs: Record<string, CatalogInfo>
  skills: IndexedSkill[]
}

export function indexPath() {
  return path.join(paths.home, "skills", "index.json")
}

export function readIndex(): CatalogIndex {
  try {
    const data = JSON.parse(readFileSync(indexPath(), "utf8"))
    if (data?.version === 1 && Array.isArray(data.skills)) return data
  } catch {}
  return { version: 1, refreshedAt: null, seenAt: null, catalogs: {}, skills: [] }
}

export function writeIndex(index: CatalogIndex) {
  const file = indexPath()
  mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(index))
  renameRetryingSync(tmp, file)
}

/** the catalogs to read: the official ones the user hasn't hidden, and the user's own. */
export function catalogList(): { source: string; official: boolean; owner: string | null }[] {
  const cfg = loadUserConfig().skills
  const hidden = new Set(cfg.hide.map((h) => h.toLowerCase()))
  const out: { source: string; official: boolean; owner: string | null }[] = OFFICIAL_CATALOGS.filter(
    (c) => !hidden.has(c.source.toLowerCase()),
  ).map((c) => ({ ...c, official: true }))
  for (const c of cfg.catalogs)
    if (!out.some((o) => o.source.toLowerCase() === c.toLowerCase()))
      out.push({ source: c, official: false, owner: null })
  return out
}

/** a catalog's skills: a sparse, shallow clone of only its SKILL.md files. */
async function readCatalog(
  src: SkillSource,
): Promise<{ commit: string; skills: { name: string; description: string; path: string }[] }> {
  const cache = path.join(paths.home, "cache")
  mkdirSync(cache, { recursive: true })
  const tmp = mkdtempSync(path.join(cache, "catalog-"))
  try {
    const dir = path.join(tmp, "repo")
    const clone = await G.git(
      [
        "clone",
        "--quiet",
        "--config",
        "core.longpaths=true",
        "--depth",
        "1",
        "--filter=blob:none",
        "--no-checkout",
        ...(src.ref ? ["--branch", src.ref] : []),
        src.url,
        dir,
      ],
      { cwd: tmp, allowFail: true },
    )
    if (clone.code !== 0) throw new Error(clone.stderr.trim().split("\n").pop() || `git clone exited ${clone.code}`)
    await G.git(["sparse-checkout", "set", "--no-cone", "SKILL.md"], { cwd: dir })
    await G.git(["checkout", "--quiet"], { cwd: dir })
    const commit = (await G.git(["rev-parse", "HEAD"], { cwd: dir })).stdout.trim()
    return {
      commit,
      skills: discoverSkills(dir)
        .filter((s) => !s.internal)
        .map((s) => ({ name: s.name, description: s.description, path: s.path })),
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

/**
 * reads the catalogs again, each only if its newest commit changed (or `force`). skills not seen
 * before are marked new, except on the first reading of a catalog, which is all new and none news.
 */
export async function refreshCatalogs(opts: { force?: boolean; only?: string[] } = {}): Promise<CatalogIndex> {
  const index = readIndex()
  const list = catalogList().filter((c) => !opts.only?.length || opts.only.includes(c.source))
  const now = Date.now()
  const work = list.map((c) => async () => {
    const prev = index.catalogs[c.source]
    let src: SkillSource
    try {
      src = parseSkillSource(c.source, paths.home)
    } catch (e) {
      index.catalogs[c.source] = {
        source: c.source,
        official: c.official,
        owner: c.owner,
        commit: null,
        indexedAt: prev?.indexedAt ?? null,
        count: prev?.count ?? 0,
        error: (e as Error).message,
      }
      return
    }
    const latest = await latestCommit(src)
    if (!opts.force && latest && prev?.commit === latest && !prev.error) return
    try {
      const read = await readCatalog(src)
      const before = new Set(index.skills.filter((s) => s.source === c.source).map((s) => s.name))
      const firstReading = !prev?.indexedAt
      const kept = index.skills.filter((s) => s.source !== c.source)
      const old = new Map(index.skills.filter((s) => s.source === c.source).map((s) => [s.name, s]))
      for (const s of read.skills) {
        kept.push({
          name: s.name,
          description: s.description,
          source: c.source,
          path: s.path,
          official: c.official,
          firstSeenAt: old.get(s.name)?.firstSeenAt ?? (firstReading || before.has(s.name) ? null : now),
        })
      }
      index.skills = kept
      index.catalogs[c.source] = {
        source: c.source,
        official: c.official,
        owner: c.owner,
        commit: read.commit,
        indexedAt: now,
        count: read.skills.length,
        error: null,
      }
    } catch (e) {
      index.catalogs[c.source] = {
        source: c.source,
        official: c.official,
        owner: c.owner,
        commit: prev?.commit ?? null,
        indexedAt: prev?.indexedAt ?? null,
        count: prev?.count ?? 0,
        error: (e as Error).message.slice(0, 300),
      }
    }
  })
  // a few at a time: each is a git fetch.
  const queue = [...work]
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      for (let job = queue.shift(); job; job = queue.shift()) await job()
    }),
  )
  // catalogs no longer listed drop out of the index.
  const listed = new Set(catalogList().map((c) => c.source))
  for (const k of Object.keys(index.catalogs)) if (!listed.has(k)) delete index.catalogs[k]
  index.skills = index.skills.filter((s) => listed.has(s.source))
  if (!opts.only?.length) index.refreshedAt = now
  writeIndex(index)
  return index
}

// ---------------------------------------------------------------- search

export interface SkillHit {
  name: string
  description: string | null
  source: string
  /** owner/repo/name: what `arco skills add` takes. */
  id: string
  official: boolean
  /** skills.sh's install count; null when it gave none. */
  installs: number | null
  from: ("catalog" | "skills.sh")[]
  score: number
}

function skillsShOrigin() {
  return (process.env.ARCO_SKILLS_SH_ORIGIN || "https://skills.sh").replace(/\/+$/, "")
}

/** skills.sh's search: skills by name and their install counts. empty when it can't be reached. */
export async function searchSkillsSh(
  query: string,
  limit = 20,
  owner: string | null = null,
): Promise<{ results: { name: string; source: string; installs: number | null }[]; error: string | null }> {
  try {
    const res = await fetch(
      `${skillsShOrigin()}/api/search?q=${encodeURIComponent(query)}&limit=${limit}${owner ? `&owner=${encodeURIComponent(owner)}` : ""}`,
      { signal: AbortSignal.timeout(8000) },
    )
    if (!res.ok) return { results: [], error: `skills.sh answered ${res.status}` }
    const body: any = await res.json()
    const list: any[] = Array.isArray(body?.skills) ? body.skills : []
    return {
      results: list
        .filter((s) => typeof s?.source === "string" && /^[^/]+\/[^/]+$/.test(s.source))
        .map((s) => ({
          name: String(s.skillId ?? s.name ?? ""),
          source: s.source,
          installs: typeof s.installs === "number" ? s.installs : null,
        }))
        .filter((s) => s.name),
      error: null,
    }
  } catch (e) {
    return {
      results: [],
      error: `couldn't reach skills.sh (${(e as Error).name === "TimeoutError" ? "timed out" : (e as Error).message})`,
    }
  }
}

const words = (s: string) =>
  s
    .toLowerCase()
    .split(/[^a-z0-9.+#]+/)
    .filter((w) => w.length > 1)

/** how well a skill matches the words: its name counts most, then its description. */
function textScore(name: string, description: string | null, terms: string[]): number {
  const n = name.toLowerCase()
  const d = (description ?? "").toLowerCase()
  let score = 0
  for (const t of terms) {
    if (n === t) score += 10
    else if (n.split("-").includes(t)) score += 7
    else if (n.includes(t)) score += 5
    if (d.includes(t)) score += 2
  }
  return score
}

/**
 * skills for a query, from the catalogs' index and skills.sh, best first: matching text, then an
 * official source, then how often it's installed.
 */
export async function searchSkills(
  query: string,
  opts: { limit?: number; online?: boolean } = {},
): Promise<{ hits: SkillHit[]; notes: string[] }> {
  const terms = words(query)
  const index = readIndex()
  const hits = new Map<string, SkillHit>()
  const key = (source: string, name: string) => `${source.toLowerCase()}/${name.toLowerCase()}`
  for (const s of index.skills) {
    const score = textScore(s.name, s.description, terms)
    if (!score) continue
    hits.set(key(s.source, s.name), {
      name: s.name,
      description: s.description,
      source: s.source,
      id: `${s.source}/${s.name}`,
      official: s.official,
      installs: null,
      from: ["catalog"],
      score,
    })
  }
  const notes: string[] = []
  if (!index.refreshedAt) notes.push("The catalogs haven't been read yet: arco skills refresh")
  if (opts.online !== false && terms.length) {
    const remote = await searchSkillsSh(query, 30)
    if (remote.error) notes.push(remote.error)
    const official = new Set(OFFICIAL_CATALOGS.map((c) => c.source.toLowerCase()))
    for (const r of remote.results) {
      const k = key(r.source, r.name)
      const hit = hits.get(k)
      if (hit) {
        hit.installs = r.installs
        hit.from.push("skills.sh")
      } else {
        const indexed = index.skills.find((s) => key(s.source, s.name) === k)
        hits.set(k, {
          name: r.name,
          description: indexed?.description ?? null,
          source: r.source,
          id: `${r.source}/${r.name}`,
          official: official.has(r.source.toLowerCase()),
          installs: r.installs,
          from: ["skills.sh"],
          // skills.sh matched it; its own text may not (it searches more than names).
          score: Math.max(textScore(r.name, indexed?.description ?? null, terms), 3),
        })
      }
    }
  }
  const rank = (h: SkillHit) => h.score + (h.official ? 4 : 0) + (h.installs ? Math.log10(h.installs + 1) : 0)
  const list = [...hits.values()].sort((a, b) => rank(b) - rank(a) || a.name.localeCompare(b.name))
  return { hits: list.slice(0, opts.limit ?? 25), notes }
}

// platforms a skill's name can be for: one named for a platform the project doesn't use doesn't fit
// it (an Expo skill for a web app). vendors that prefix every skill of theirs aren't platforms here.
const PLATFORMS = [
  "expo",
  "react-native",
  "flutter",
  "dart",
  "angular",
  "vue",
  "nuxt",
  "svelte",
  "azure",
  "aws",
  "amazon",
  "gcp",
  "google-cloud",
  "cloudflare",
  "supabase",
  "firebase",
  "stripe",
  "django",
  "fastapi",
  "flask",
  "rails",
  "laravel",
  "dotnet",
  "java",
  "kotlin",
  "swift",
  "ios",
  "android",
  "terraform",
  "remotion",
  "prisma",
  "drizzle",
  "convex",
  "clerk",
  "shopify",
  "wordpress",
  "unity",
  "unreal",
]

function forOtherPlatform(name: string, topics: Set<string>): boolean {
  const parts = name.toLowerCase().split(/[-_.]/)
  const terms = new Set([...parts, ...parts.slice(1).map((p, i) => `${parts[i]}-${p}`)])
  return PLATFORMS.some((p) => terms.has(p) && !topics.has(p))
}

export interface Suggestion extends SkillHit {
  /** why it fits: what in the project it matched. */
  reasons: string[]
}

/**
 * skills that fit a project, from what it's built with: for each topic its files point to, the
 * catalogs' and skills.sh's best matches, leaving out skills already installed (by name).
 */
export async function suggestSkills(
  signals: { topic: string; why: string }[],
  installed: Set<string>,
  opts: { limit?: number; online?: boolean } = {},
): Promise<{ suggestions: Suggestion[]; notes: string[] }> {
  const found = new Map<string, Suggestion>()
  const notes = new Set<string>()
  const topics = new Set(signals.flatMap((s) => [s.topic, s.topic.replace(/\.js$/, "")]))
  // ten topics are plenty, and keep skills.sh's search from being asked too much.
  for (const s of signals.slice(0, 10)) {
    const r = await searchSkills(s.topic, { limit: 12, online: opts.online })
    for (const n of r.notes) notes.add(n)
    let taken = 0
    for (const h of r.hits) {
      // each topic adds its best few, so one framework doesn't crowd out the rest.
      if (taken >= 3) break
      if (installed.has(h.name) || forOtherPlatform(h.name, topics)) continue
      // a match on the topic itself, not on words around it.
      if (
        !h.name.toLowerCase().includes(s.topic.split(/[^a-z0-9]/)[0]!) &&
        !(h.description ?? "").toLowerCase().includes(s.topic)
      )
        continue
      const k = h.id.toLowerCase()
      const prev = found.get(k)
      taken++
      if (prev) {
        prev.score += h.score
        if (!prev.reasons.includes(s.why)) prev.reasons.push(s.why)
      } else found.set(k, { ...h, reasons: [s.why] })
    }
  }
  const rank = (h: Suggestion) => h.score + (h.official ? 4 : 0) + (h.installs ? Math.log10(h.installs + 1) : 0)
  // the leading ones skills.sh's topic searches didn't count: asked by name, so how widely each is
  // used weighs in before the list is cut.
  if (opts.online !== false) {
    const lead = [...found.values()]
      .sort((a, b) => rank(b) - rank(a))
      .slice(0, 24)
      .filter((h) => h.installs === null)
    await Promise.all(
      lead.map(async (h) => {
        const r = await searchSkillsSh(h.name, 5, h.source.split("/")[0]!)
        const same = r.results.find((x) => x.source.toLowerCase() === h.source.toLowerCase() && x.name === h.name)
        if (same) h.installs = same.installs
      }),
    )
  }
  // hardly anyone uses it (skills.sh counted it): not a suggestion, though a search still finds it.
  const kept = [...found.values()].filter((h) => h.installs === null || h.installs >= 100)
  return { suggestions: kept.sort((a, b) => rank(b) - rank(a)).slice(0, opts.limit ?? 12), notes: [...notes] }
}

/** what the catalogs gained since the user last looked, and marks it seen when asked. */
export function catalogNews(markSeen: boolean): { since: number | null; skills: IndexedSkill[] } {
  const index = readIndex()
  const since = index.seenAt
  const fresh = index.skills.filter((s) => s.firstSeenAt !== null && (since === null || s.firstSeenAt > since))
  if (markSeen) {
    index.seenAt = Date.now()
    writeIndex(index)
  }
  return { since, skills: fresh.sort((a, b) => (b.firstSeenAt ?? 0) - (a.firstSeenAt ?? 0)) }
}

export function catalogsExist() {
  return existsSync(indexPath())
}
