/**
 * mentions in a chat (chat/mentions.ts), as the daemon knows them: what @ and # can name in a chat's folder (its
 * files, arco's sessions, the repository's open pull requests), for the box to offer while it's written, and what
 * each one is, for the agent to be given with the message. files and pull requests are listed at most every half
 * minute per folder.
 */
import path from "node:path"
import { existsSync, readdirSync, statSync } from "node:fs"
import type { Daemon } from "../daemon.ts"
import type { Runtime } from "./shared.ts"
import * as G from "../git/git.ts"
import { childView } from "../coordination/subagents.ts"
import type { MentionLookups } from "../chat/mentions.ts"
import { gh } from "./prs.ts"

/** one thing the box offers: what it shows, and what it puts in the message. */
export interface MentionCandidate {
  kind: "file" | "session" | "pr"
  label: string
  detail: string
  insert: string
}

const FRESH_MS = 30_000
const MAX_FILES = 20_000
const SKIP = new Set(["node_modules", ".git", "dist", "build", "target", ".next", ".venv", "__pycache__"])

const files = new Map<string, { at: number; list: Promise<string[]> }>()
const prs = new Map<string, { at: number; list: Promise<{ number: number; title: string; branch: string }[]> }>()

/** a folder's files: git's (tracked, and untracked but not ignored), else a walk a few levels down. */
async function filesOf(cwd: string): Promise<string[]> {
  const r = await G.git(["ls-files", "--cached", "--others", "--exclude-standard"], { cwd, allowFail: true })
  if (r.code === 0) return r.stdout.split("\n").filter(Boolean).slice(0, MAX_FILES)
  const out: string[] = []
  const walk = (dir: string, rel: string, depth: number) => {
    if (depth > 4 || out.length >= MAX_FILES) return
    let names: string[] = []
    try {
      names = readdirSync(dir)
    } catch {
      return
    }
    for (const n of names) {
      if (n.startsWith(".") || SKIP.has(n)) continue
      const full = path.join(dir, n)
      const r2 = rel ? `${rel}/${n}` : n
      let dirent = false
      try {
        dirent = statSync(full).isDirectory()
      } catch {
        continue
      }
      if (dirent) walk(full, r2, depth + 1)
      else out.push(r2)
    }
  }
  walk(cwd, "", 0)
  return out
}

function cached<T>(m: Map<string, { at: number; list: Promise<T> }>, key: string, load: () => Promise<T>) {
  const c = m.get(key)
  if (c && Date.now() - c.at < FRESH_MS) return c.list
  const list = load().catch(() => [] as unknown as T)
  m.set(key, { at: Date.now(), list })
  return list
}

async function prsOf(cwd: string) {
  if (!Bun.which("gh")) return []
  return cached(prs, cwd, async () => {
    const r = await gh(cwd, ["pr", "list", "--json", "number,title,headRefName", "--limit", "50"])
    if (r.code !== 0) return []
    return (JSON.parse(r.out) as any[]).map((p) => ({
      number: Number(p.number),
      title: String(p.title ?? ""),
      branch: String(p.headRefName ?? ""),
    }))
  })
}

/** a file path's score for a query: lower is better; null when it doesn't match. */
function fileScore(rel: string, q: string): number | null {
  if (!q) return rel.split("/").length
  const low = rel.toLowerCase()
  const base = low.slice(low.lastIndexOf("/") + 1)
  if (base.startsWith(q)) return 0 + rel.length / 1000
  if (base.includes(q)) return 1 + rel.length / 1000
  if (low.includes(q)) return 2 + rel.length / 1000
  return null
}

/** what @ or # offers in a chat for what's been typed after it. */
export async function mentionCandidates(
  d: Daemon,
  rt: Runtime,
  sigil: "@" | "#",
  query: string,
  limit = 8,
): Promise<MentionCandidate[]> {
  const cwd = rt.info.worktreePath
  const q = query.toLowerCase()
  if (sigil === "#") {
    const list = await prsOf(cwd)
    return list
      .filter((p) => !q || String(p.number).startsWith(q) || p.title.toLowerCase().includes(q))
      .slice(0, limit)
      .map((p) => ({ kind: "pr", label: `#${p.number}`, detail: `${p.title} · ${p.branch}`, insert: `#${p.number}` }))
  }
  const sessions: MentionCandidate[] = [...d.runtimes.values()]
    .filter((x) => x !== rt && x.info.kind === "task" && !x.info.done)
    .filter((x) => !q || x.info.id.toLowerCase().startsWith(q) || x.info.title.toLowerCase().includes(q))
    .sort((a, b) => (b.info.lastActivityAt ?? 0) - (a.info.lastActivityAt ?? 0))
    .slice(0, 4)
    .map((x) => ({
      kind: "session",
      label: `@${x.info.id}`,
      detail: `${x.info.title} · ${x.info.agent} · ${childView(x.info).state}`,
      insert: `@${x.info.id}`,
    }))
  const all = existsSync(cwd) ? await cached(files, cwd, () => filesOf(cwd)) : []
  const found = all
    .map((f) => ({ f, s: fileScore(f, q) }))
    .filter((x) => x.s !== null)
    .sort((a, b) => a.s! - b.s!)
    .slice(0, limit - Math.min(sessions.length, 3))
    .map(({ f }) => ({ kind: "file" as const, label: `@${f}`, detail: "file", insert: `@${f}` }))
  return [...sessions.slice(0, 3), ...found].slice(0, limit)
}

/** what each mention in a chat's message is, for the agent. */
export function mentionLookups(d: Daemon, rt: Runtime): MentionLookups {
  const cwd = rt.info.worktreePath
  return {
    session: (id) => {
      const x = d.runtimes.get(id)
      if (!x || x === rt) return null
      const v = childView(x.info)
      return `arco session "${x.info.title}" · ${x.info.agent}${x.info.accountId ? ` on ${x.info.accountId}` : ""} · ${v.state}${x.info.branch ? ` · branch ${x.info.branch}` : ""} · folder ${x.info.worktreePath}`
    },
    file: (rel) => {
      const full = path.resolve(cwd, rel)
      return existsSync(full) ? `file ${full}` : null
    },
    pr: async (n) => {
      if (!Bun.which("gh")) return null
      const r = await gh(cwd, ["pr", "view", String(n), "--json", "number,title,url,state,headRefName,baseRefName"])
      if (r.code !== 0) return null
      const v = JSON.parse(r.out)
      return `pull request "${v.title}" (${String(v.state).toLowerCase()}) ${v.url} · ${v.headRefName} into ${v.baseRefName}`
    },
  }
}
