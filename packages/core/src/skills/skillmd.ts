/** SKILL.md: a skill's name and description from its front matter, and the skills a folder or repository holds. */
import path from "node:path"
import { readdirSync, readFileSync, type Dirent } from "node:fs"
import type { SkillMeta } from "./skill-model.ts"

// ---------------------------------------------------------------- SKILL.md

/** the folder name the skills tool gives a skill name. */
export function sanitizeName(name: string): string {
  const s = name
    .toLowerCase()
    .replace(/[^a-z0-9._]+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "")
  return s.slice(0, 255) || "unnamed-skill"
}

export const ESCAPES =
  /\x1b\][\s\S]*?(?:\x07|\x1b\\)|\x1b[P^_][\s\S]*?\x1b\\|\x1b\[[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]|\x1b[\x20-\x7e]|[\x80-\x9f]|[\x00-\x08\x0b-\x1f\x7f]/g

/** text from a skill shown in a terminal: no escape sequences, one line. */
export function cleanText(s: string): string {
  return s
    .replace(ESCAPES, "")
    .replace(/[\r\n]+/g, " ")
    .trim()
}

export function parseFrontmatter(raw: string): Record<string, unknown> {
  const m = /^﻿?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw)
  if (!m) return {}
  try {
    const data = Bun.YAML.parse(m[1]!)
    if (data && typeof data === "object" && !Array.isArray(data)) return data as Record<string, unknown>
  } catch {}
  return looseFrontmatter(m[1]!)
}

/**
 * top-level `key: value` lines, for frontmatter strict YAML rejects (an unquoted description with
 * ": " in it, which many skills have): the rest of the line is the value, a `>` or `|` block its
 * indented lines, and quotes around it are dropped.
 */
export function looseFrontmatter(text: string): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([A-Za-z0-9_-]+):\s?(.*)$/.exec(lines[i]!)
    if (!kv) continue
    let value = kv[2]!.trim()
    if (/^[>|][-+]?$/.test(value)) {
      const block: string[] = []
      while (i + 1 < lines.length && (/^\s+\S/.test(lines[i + 1]!) || !lines[i + 1]!.trim()))
        block.push(lines[++i]!.trim())
      value = block.join(value.startsWith(">") ? " " : "\n").trim()
    } else if (!value) continue
    else if (/^(["']).*\1$/.test(value)) value = value.slice(1, -1)
    out[kv[1]!] = value
  }
  return out
}

/** the skill in `dir`, or null when it has no SKILL.md, or one without a name or description. */
export function readSkill(dir: string, root: string): SkillMeta | null {
  const file = path.join(dir, "SKILL.md")
  let raw: string
  try {
    raw = readFileSync(file, "utf8")
  } catch {
    return null
  }
  const data = parseFrontmatter(raw)
  const name = typeof data.name === "string" ? cleanText(data.name) : ""
  const description = typeof data.description === "string" ? cleanText(data.description) : ""
  if (!name || !description) return null
  const meta = data.metadata && typeof data.metadata === "object" ? (data.metadata as Record<string, unknown>) : {}
  return {
    name: sanitizeName(name),
    description,
    license: typeof data.license === "string" ? cleanText(data.license) : null,
    internal: meta.internal === true,
    dir,
    path: path.relative(root, file).split(path.sep).join("/"),
  }
}

export const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", "__pycache__"])

/**
 * the skills in a source checkout: a SKILL.md at its root, under skills/ (and its .curated,
 * .experimental and .system folders), in agents' skill folders, anywhere up to five levels down.
 * a skill's own subfolders aren't searched; the first of two skills with one name wins.
 */
export function discoverSkills(root: string, subpath: string | null = null): SkillMeta[] {
  const start = subpath ? path.join(root, subpath) : root
  const found: SkillMeta[] = []
  const seen = new Set<string>()
  const add = (dir: string) => {
    const s = readSkill(dir, root)
    if (!s || seen.has(s.name)) return Boolean(s)
    seen.add(s.name)
    found.push(s)
    return true
  }
  if (add(start)) return found
  const walk = (dir: string, depth: number) => {
    if (depth > 5) return
    let entries: Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    // skills/ first, so a collection's own skills win over copies elsewhere in it.
    entries.sort((a, b) => (a.name === "skills" ? -1 : b.name === "skills" ? 1 : a.name.localeCompare(b.name)))
    for (const e of entries) {
      if (!e.isDirectory() || SKIP_DIRS.has(e.name)) continue
      const sub = path.join(dir, e.name)
      if (!add(sub)) walk(sub, depth + 1)
    }
  }
  walk(start, 1)
  return found
}
