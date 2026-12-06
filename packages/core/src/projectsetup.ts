/**
 * An agent-ready repository, laid out the way well-kept repositories are for coding agents:
 *
 *   AGENTS.md            the one set of instructions (Codex, OpenCode, Antigravity, Grok, Copilot,
 *                        Cursor... read it); CLAUDE.md holds `@AGENTS.md` so Claude Code does too
 *   .agents/skills/      the project's skills, pinned in skills-lock.json (skills.ts)
 *   .claude/skills/      links to them for Claude Code
 *   .mcp.json            the project's MCP servers (Claude Code and Grok read it; arco gives them
 *                        to Codex and OpenCode in its sessions)
 *   arco.toml            how arco works here: worktree setup, review, pipelines
 *
 * `arco init` lays that out without replacing anything that's there, and the readiness checks say
 * what's missing. In arco's sessions each agent gets what it doesn't read itself: Claude Code the
 * project's skills through --add-dir when a worktree has no working links (as on Windows, where git
 * doesn't keep them), Codex and OpenCode the servers in .mcp.json.
 */
import path from "node:path"
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { detectStack } from "./stack.ts"
import { claudeHome, linkKind, makeLink } from "./skills.ts"

/** The checkout `cwd` is in: the nearest folder with a .git (a worktree's is a file). */
export function checkoutRoot(cwd: string): string | null {
  let dir = path.resolve(cwd)
  for (;;) {
    if (existsSync(path.join(dir, ".git"))) return dir
    const up = path.dirname(dir)
    if (up === dir) return null
    dir = up
  }
}

function hasWorkingSkill(dir: string): boolean {
  try {
    return statSync(path.join(realpathSync(dir), "SKILL.md")).isFile()
  } catch {
    return false
  }
}

/**
 * For Claude Code in an arco session: the project's skills it wouldn't find (no working link in the
 * checkout's .claude/skills), linked into a folder of the session's own to pass with --add-dir.
 * Null when there are none.
 */
export function claudeSkillsView(cwd: string, sessionDir: string): string | null {
  const root = checkoutRoot(cwd)
  if (!root) return null
  const skills = path.join(root, ".agents", "skills")
  if (!existsSync(skills)) return null
  const view = path.join(sessionDir, "skills-view")
  let linked = 0
  for (const e of readdirSync(skills, { withFileTypes: true })) {
    const src = path.join(skills, e.name)
    if (!hasWorkingSkill(src) || hasWorkingSkill(path.join(root, ".claude", "skills", e.name))) continue
    if (makeLink(src, path.join(view, ".claude", "skills", e.name)).ok) linked++
  }
  return linked ? view : null
}

// ---------------------------------------------------------------- .mcp.json

export interface McpServer {
  type: "stdio" | "http" | "sse"
  command?: string
  args?: string[]
  env?: Record<string, string>
  url?: string
  headers?: Record<string, string>
}

/** The project's MCP servers from its .mcp.json; an error when the file can't be read. */
export function readProjectMcp(root: string): {
  servers: Record<string, McpServer>
  error: string | null
  exists: boolean
} {
  const file = path.join(root, ".mcp.json")
  if (!existsSync(file)) return { servers: {}, error: null, exists: false }
  try {
    const data = JSON.parse(readFileSync(file, "utf8"))
    const raw = data?.mcpServers
    if (!raw || typeof raw !== "object") return { servers: {}, error: ".mcp.json has no mcpServers", exists: true }
    const servers: Record<string, McpServer> = {}
    for (const [name, s] of Object.entries<any>(raw)) {
      if (!s || typeof s !== "object") continue
      const type = s.type === "http" || s.type === "sse" ? s.type : s.url && !s.command ? "http" : "stdio"
      servers[name] = {
        type,
        ...(typeof s.command === "string" ? { command: s.command } : {}),
        ...(Array.isArray(s.args) ? { args: s.args.map(String) } : {}),
        ...(s.env && typeof s.env === "object"
          ? { env: Object.fromEntries(Object.entries(s.env).map(([k, v]) => [k, String(v)])) }
          : {}),
        ...(typeof s.url === "string" ? { url: s.url } : {}),
        ...(s.headers && typeof s.headers === "object"
          ? { headers: Object.fromEntries(Object.entries(s.headers).map(([k, v]) => [k, String(v)])) }
          : {}),
      }
    }
    return { servers, error: null, exists: true }
  } catch (e) {
    return { servers: {}, error: `.mcp.json isn't valid JSON (${(e as Error).message})`, exists: true }
  }
}

/**
 * Whether a server can be handed on as written. One whose settings use ${VAR} (a key, a token) is
 * left to the agent's own config: expanding it would put the secret on a command line.
 */
function handOnProblem(s: McpServer): string | null {
  const values = [s.command, s.url, ...(s.args ?? []), ...Object.values(s.env ?? {}), ...Object.values(s.headers ?? {})]
  if (values.some((v) => typeof v === "string" && /\$\{[^}]+\}/.test(v)))
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the message names the ${...} syntax
    return "it uses ${...} values; add it to the agent's own config"
  if (s.type === "stdio" && !s.command) return "it has no command"
  if (s.type !== "stdio" && !s.url) return "it has no url"
  if (s.type === "sse") return "Codex and OpenCode take stdio and HTTP servers, not SSE"
  return null
}

const tomlKey = (k: string) => (/^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k))
const tomlStrings = (a: string[]) => `[${a.map((x) => JSON.stringify(x)).join(",")}]`
const tomlTable = (o: Record<string, string>) =>
  `{ ${Object.entries(o)
    .map(([k, v]) => `${tomlKey(k)} = ${JSON.stringify(v)}`)
    .join(", ")} }`

/** -c flags that give Codex the project's servers (arco's own name is kept for arco's tools). */
export function codexMcpArgs(servers: Record<string, McpServer>): {
  args: string[]
  skipped: { name: string; reason: string }[]
} {
  const args: string[] = []
  const skipped: { name: string; reason: string }[] = []
  for (const [name, s] of Object.entries(servers)) {
    if (name === "arco") continue
    const why = handOnProblem(s)
    if (why) {
      skipped.push({ name, reason: why })
      continue
    }
    const k = `mcp_servers.${tomlKey(name)}`
    if (s.type === "stdio") {
      args.push("-c", `${k}.command=${JSON.stringify(s.command)}`)
      if (s.args?.length) args.push("-c", `${k}.args=${tomlStrings(s.args)}`)
      if (s.env && Object.keys(s.env).length) args.push("-c", `${k}.env=${tomlTable(s.env)}`)
    } else {
      args.push("-c", `${k}.url=${JSON.stringify(s.url)}`)
      if (s.headers && Object.keys(s.headers).length) args.push("-c", `${k}.http_headers=${tomlTable(s.headers)}`)
    }
  }
  return { args, skipped }
}

/** OpenCode's `mcp` entries for the project's servers. */
export function opencodeMcp(servers: Record<string, McpServer>): {
  mcp: Record<string, unknown>
  skipped: { name: string; reason: string }[]
} {
  const mcp: Record<string, unknown> = {}
  const skipped: { name: string; reason: string }[] = []
  for (const [name, s] of Object.entries(servers)) {
    if (name === "arco") continue
    const why = handOnProblem(s)
    if (why) {
      skipped.push({ name, reason: why })
      continue
    }
    mcp[name] =
      s.type === "stdio"
        ? {
            type: "local",
            command: [s.command!, ...(s.args ?? [])],
            ...(s.env ? { environment: s.env } : {}),
            enabled: true,
          }
        : { type: "remote", url: s.url, ...(s.headers ? { headers: s.headers } : {}), enabled: true }
  }
  return { mcp, skipped }
}

// ---------------------------------------------------------------- arco init

const SCRIPT_ORDER = ["dev", "start", "build", "test", "lint", "typecheck", "format"]

/** How dependencies are installed here, from the lock file present. */
function installCommand(root: string): string | null {
  if (existsSync(path.join(root, "bun.lock")) || existsSync(path.join(root, "bun.lockb"))) return "bun install"
  if (existsSync(path.join(root, "pnpm-lock.yaml"))) return "pnpm install"
  if (existsSync(path.join(root, "yarn.lock"))) return "yarn install"
  if (existsSync(path.join(root, "package-lock.json"))) return "npm ci"
  if (existsSync(path.join(root, "uv.lock"))) return "uv sync"
  if (existsSync(path.join(root, "poetry.lock"))) return "poetry install"
  if (existsSync(path.join(root, "Cargo.lock"))) return "cargo fetch"
  if (existsSync(path.join(root, "go.sum"))) return "go mod download"
  return null
}

function runner(root: string): string {
  if (existsSync(path.join(root, "bun.lock")) || existsSync(path.join(root, "bun.lockb"))) return "bun run"
  if (existsSync(path.join(root, "pnpm-lock.yaml"))) return "pnpm"
  if (existsSync(path.join(root, "yarn.lock"))) return "yarn"
  return "npm run"
}

/** A first AGENTS.md: what arco can tell about the project, and plain markers for the rest. */
export function agentsMdDraft(root: string): string {
  let pkg: any = null
  try {
    pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"))
  } catch {}
  const name = pkg?.name ?? path.basename(root)
  const stack = detectStack(root).map((s) => s.topic)
  const lines = [
    `# ${name}`,
    "",
    pkg?.description ? String(pkg.description) : "What this project is and does: not written yet.",
    "",
  ]
  if (stack.length) lines.push(`Built with ${stack.join(", ")}.`, "")
  lines.push("## Commands", "")
  const install = installCommand(root)
  if (install) lines.push(`- Install: \`${install}\``)
  const scripts = Object.keys(pkg?.scripts ?? {})
  for (const s of SCRIPT_ORDER.filter((x) => scripts.includes(x)))
    lines.push(`- ${s[0]!.toUpperCase()}${s.slice(1)}: \`${runner(root)} ${s}\``)
  if (!install && !scripts.length) lines.push("- Not written yet: how to build, test and run it.")
  lines.push("", "## Layout", "")
  const dirs = readdirSync(root, { withFileTypes: true }).filter(
    (e) =>
      e.isDirectory() &&
      !e.name.startsWith(".") &&
      !["node_modules", "dist", "build", "target", "vendor", "out"].includes(e.name),
  )
  for (const d of dirs) lines.push(`- \`${d.name}/\``)
  if (!dirs.length) lines.push("- Not written yet: where things are.")
  lines.push(
    "",
    "## Conventions",
    "",
    "- Not written yet: code style, patterns to follow, what to avoid.",
    "",
    "## Skills",
    "",
    "Skills for this project live in `.agents/skills/`, pinned in `skills-lock.json`; commit both. Add one with `arco skills add <owner/repo>`; a fresh clone gets them with `arco skills restore`.",
    "",
    "`.claude/skills/` holds only links to them, for Claude Code. Never copy skill files there or commit copies: if a link there is missing, broken or a folder, run `arco skills restore` and commit what it changes.",
    "",
  )
  return lines.join("\n")
}

const GITIGNORE = [".claude/settings.local.json", "CLAUDE.local.md"]

export interface InitResult {
  root: string
  created: string[]
  kept: string[]
  notes: string[]
}

/** Lays out an agent-ready repository; nothing that's there is replaced. */
export function initProject(root: string): InitResult {
  const created: string[] = []
  const kept: string[] = []
  const notes: string[] = []
  const at = (f: string) => path.join(root, f)
  const agentsMd = existsSync(at("AGENTS.md"))
  const claudeMd = existsSync(at("CLAUDE.md"))
  if (agentsMd) kept.push("AGENTS.md")
  else if (claudeMd) {
    kept.push("CLAUDE.md")
    notes.push(
      "CLAUDE.md holds this project's instructions, which only Claude Code (and Grok) read. Moving them to AGENTS.md, with `@AGENTS.md` left in CLAUDE.md, gives every agent the same ones.",
    )
  } else {
    writeFileSync(at("AGENTS.md"), agentsMdDraft(root))
    created.push("AGENTS.md")
  }
  if (!claudeMd && (agentsMd || created.includes("AGENTS.md"))) {
    writeFileSync(at("CLAUDE.md"), "@AGENTS.md\n")
    created.push("CLAUDE.md")
  } else if (claudeMd && !kept.includes("CLAUDE.md")) kept.push("CLAUDE.md")
  if (claudeMd && agentsMd && !/@AGENTS\.md/.test(readFileSync(at("CLAUDE.md"), "utf8"))) {
    notes.push(
      "CLAUDE.md doesn't import AGENTS.md: Claude Code reads only CLAUDE.md when it's there. Add a line `@AGENTS.md` to it.",
    )
  }
  const skills = at(path.join(".agents", "skills"))
  // An empty folder isn't one git keeps: it gets the .gitkeep too.
  if (existsSync(skills) && readdirSync(skills).length) kept.push(".agents/skills/")
  else {
    mkdirSync(skills, { recursive: true })
    writeFileSync(path.join(skills, ".gitkeep"), "")
    created.push(".agents/skills/")
    notes.push(
      "Skills added to this project (arco skills add) go in .agents/skills, each with a link in .claude/skills for Claude Code: .claude/ appears with the first one.",
    )
  }
  if (existsSync(at("arco.toml"))) kept.push("arco.toml")
  else {
    const install = installCommand(root)
    const toml = [
      "# How arco works in this repository. Shared with the team: commit it.",
      "",
      "[worktree]",
      "# Untracked files each new worktree gets a copy of.",
      'copy = [".env", ".env.local"]',
      install
        ? `# Run in a new worktree before its agent starts.\nsetup = ${JSON.stringify(install)}`
        : '# Run in a new worktree before its agent starts, e.g. "npm ci".\n# setup = ""',
      "",
      "[review]",
      "# Extra instructions for every reviewing agent.",
      '# guidelines = ""',
      "",
    ].join("\n")
    writeFileSync(at("arco.toml"), toml)
    created.push("arco.toml")
  }
  const ignore = existsSync(at(".gitignore")) ? readFileSync(at(".gitignore"), "utf8") : ""
  const missing = GITIGNORE.filter((l) => !ignore.split(/\r?\n/).some((x) => x.trim() === l))
  if (missing.length) {
    appendFileSync(
      at(".gitignore"),
      `${ignore && !ignore.endsWith("\n") ? "\n" : ""}${ignore ? "\n" : ""}# Personal agent settings\n${missing.join("\n")}\n`,
    )
    created.push(`.gitignore (${missing.join(", ")})`)
  }
  if (!existsSync(at(".mcp.json")))
    notes.push("No .mcp.json: the project's MCP servers go there (arco gives them to Codex and OpenCode too).")
  return { root, created, kept, notes }
}

// ---------------------------------------------------------------- readiness

export interface Readiness {
  id: string
  label: string
  status: "ok" | "info" | "warn"
  detail: string
  fix: string | null
}

/**
 * Claude Code's links to the project's skills: copies of a skill where a link belongs (git on
 * Windows commits a junction as one), links git checked out as small files, or junctions that stay
 * out of git because Windows can't make symlinks here.
 */
function skillLinksReadiness(root: string, names: string[]): Readiness | null {
  if (!names.length) return null
  const kind = linkKind()
  const what = (n: string) => {
    const link = path.join(root, ".claude", "skills", n)
    try {
      const st = lstatSync(link)
      if (st.isSymbolicLink()) return path.isAbsolute(readlinkSync(link)) ? "junction" : "link"
      return st.isDirectory() ? "copy" : "file"
    } catch {
      return "none"
    }
  }
  const copies = names.filter((n) => what(n) === "copy")
  const files = names.filter((n) => what(n) === "file")
  const missing = names.filter((n) => what(n) === "none")
  const junctions = names.filter((n) => what(n) === "junction")
  if (copies.length || files.length) {
    const parts = [
      copies.length ? `${copies.join(", ")}: a copy of the skill, not a link` : "",
      files.length ? `${files.join(", ")}: a link git checked out as a file` : "",
    ].filter(Boolean)
    return {
      id: "skill-links",
      label: "skill links",
      status: "warn",
      detail: `in .claude/skills, ${parts.join("; ")}`,
      fix: kind === "junction" && !copies.length ? "arco skills links --enable" : "arco skills restore",
    }
  }
  if (missing.length && existsSync(claudeHome())) {
    return {
      id: "skill-links",
      label: "skill links",
      status: "info",
      detail: `${missing.join(", ")}: no link in .claude/skills, so Claude Code outside arco doesn't see ${missing.length > 1 ? "them" : "it"}`,
      fix: "arco skills restore",
    }
  }
  if (process.platform === "win32" && junctions.length && kind === "junction") {
    return {
      id: "skill-links",
      label: "skill links",
      status: "info",
      detail:
        "junctions, as Windows Developer Mode is off: git can't share them, so they stay out of git here and a clone makes its own (arco skills restore)",
      fix: "arco skills links --enable",
    }
  }
  if (junctions.length)
    return {
      id: "skill-links",
      label: "skill links",
      status: "info",
      detail: `${junctions.join(", ")}: junctions that can be symlinks git shares now`,
      fix: "arco skills links",
    }
  return {
    id: "skill-links",
    label: "skill links",
    status: "ok",
    detail: "symlinks in .claude/skills that git shares",
    fix: null,
  }
}

/** What an agent working here finds, and what's missing. */
export function projectReadiness(root: string, committed: Set<string>): Readiness[] {
  const out: Readiness[] = []
  const at = (f: string) => path.join(root, f)
  const agents = existsSync(at("AGENTS.md"))
  const claude = existsSync(at("CLAUDE.md"))
  if (agents) {
    const size = statSync(at("AGENTS.md")).size
    out.push({
      id: "agents-md",
      label: "AGENTS.md",
      status: size > 32 * 1024 ? "warn" : "ok",
      detail:
        size > 32 * 1024
          ? `${Math.round(size / 1024)} KiB: Codex reads only the first 32 KiB`
          : "instructions every agent reads",
      fix: null,
    })
    if (claude && !/@AGENTS\.md/.test(readFileSync(at("CLAUDE.md"), "utf8"))) {
      out.push({
        id: "claude-md",
        label: "CLAUDE.md",
        status: "warn",
        detail: "doesn't import AGENTS.md, so Claude Code reads only CLAUDE.md",
        fix: "add a line @AGENTS.md to CLAUDE.md",
      })
    }
  } else {
    out.push({
      id: "agents-md",
      label: "AGENTS.md",
      status: "info",
      detail: claude
        ? "missing: only Claude Code and Grok get instructions (from CLAUDE.md)"
        : "missing: agents get no instructions for this project",
      fix: "arco init",
    })
  }
  const skillsDir = at(path.join(".agents", "skills"))
  if (existsSync(skillsDir)) {
    const names = readdirSync(skillsDir, { withFileTypes: true })
      .filter((e) => (e.isDirectory() || e.isSymbolicLink()) && existsSync(path.join(skillsDir, e.name, "SKILL.md")))
      .map((e) => e.name)
    const uncommitted = names.filter((n) => !committed.has(`.agents/skills/${n}/SKILL.md`))
    out.push({
      id: "project-skills",
      label: "project skills",
      status: uncommitted.length ? "info" : "ok",
      detail: !names.length
        ? "none yet"
        : uncommitted.length
          ? `${uncommitted.join(", ")} not committed: the team and new worktrees don't have ${uncommitted.length > 1 ? "them" : "it"}`
          : `${names.length} in .agents/skills`,
      fix: !names.length
        ? "arco skills suggest"
        : uncommitted.length
          ? "git add .agents/skills skills-lock.json"
          : null,
    })
    const links = skillLinksReadiness(root, names)
    if (links) out.push(links)
  }
  const mcp = readProjectMcp(root)
  if (mcp.exists)
    out.push({
      id: "mcp-json",
      label: ".mcp.json",
      status: mcp.error ? "warn" : "ok",
      detail: mcp.error ?? `${Object.keys(mcp.servers).length} MCP servers for this project`,
      fix: null,
    })
  return out
}
