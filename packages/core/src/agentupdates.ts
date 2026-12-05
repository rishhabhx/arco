/**
 * Whether the coding agents installed here are up to date, and updating one the only way that's
 * safe: through the package manager that provably owns its files, judged from where its command
 * really leads (through npm's shims and symlinks). Anything else (a native installer, Homebrew,
 * Nix, a pinned or read-only install) is left to the user, with the agent's own way named.
 */
import { realpathSync } from "node:fs"
import { ADAPTERS, resolveArgv, whichFresh } from "./adapters.ts"
import { compareVersions } from "./release.ts"
import { registryUrl } from "./update.ts"
import type { AgentKind } from "./types.ts"

/** The npm package each agent ships as, where it does. */
export const AGENT_PACKAGES: Partial<Record<AgentKind, string>> = {
  claude: "@anthropic-ai/claude-code",
  codex: "@openai/codex",
  opencode: "opencode-ai",
}

/** The agent's own way to update itself, for installs no package manager owns. */
const OWN_UPDATE: Partial<Record<AgentKind, string>> = {
  claude: "claude update",
  opencode: "opencode upgrade",
}

export type Owner = "npm" | "bun" | "pnpm" | "manual"

export interface AgentVersion {
  agent: AgentKind
  installed: string | null
  latest: string | null
  outdated: boolean
  owner: Owner
  /** Where its command leads. */
  path: string | null
  /** What updates it: arco agents update runs it for an owned install; otherwise it's for the user. */
  update: string | null
}

/** The first version number in an agent's --version output. */
export function parseVersion(out: string): string | null {
  return /(\d+\.\d+\.\d+(?:-[\w.]+)?)/.exec(out)?.[1] ?? null
}

/** Who owns an install, from the paths its command leads to. */
export function ownerOf(paths: string[], pkg: string): Owner {
  const at = `/node_modules/${pkg}/`
  for (const raw of paths) {
    const p = raw.replace(/\\/g, "/")
    if (!p.includes(at)) continue
    if (/\/\.bun\/install\/global\//i.test(p)) return "bun"
    if (/\/pnpm\/(global|.*\/global)\//i.test(p) || /\/\.pnpm\//.test(p)) return "pnpm"
    // Nix and other read-only stores are no package manager's to change.
    if (/^\/nix\/store\//.test(p)) return "manual"
    return "npm"
  }
  return "manual"
}

/** The command that updates an owned install. */
export function updateCommand(owner: Owner, pkg: string): string[] | null {
  if (owner === "npm") return ["npm", "install", "--global", `${pkg}@latest`]
  if (owner === "bun") return ["bun", "add", "--global", `${pkg}@latest`]
  if (owner === "pnpm") return ["pnpm", "add", "--global", `${pkg}@latest`]
  return null
}

async function latestOf(pkg: string): Promise<string | null> {
  try {
    const r = await fetch(`${registryUrl()}/${pkg.replace("/", "%2f")}/latest`, { signal: AbortSignal.timeout(8000) })
    if (!r.ok) return null
    const v = (await r.json()) as { version?: string }
    return typeof v.version === "string" ? v.version : null
  } catch {
    return null
  }
}

async function versionOf(argv: string[]): Promise<string | null> {
  try {
    const p = Bun.spawn([...argv, "--version"], { stdout: "pipe", stderr: "ignore", stdin: "ignore", windowsHide: true })
    const timer = setTimeout(() => p.kill(), 15_000)
    const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited])
    clearTimeout(timer)
    return code === 0 ? parseVersion(out) : null
  } catch {
    return null
  }
}

/** Each installed agent that ships on npm: its version, the latest, and who owns the install. */
export async function agentVersions(): Promise<AgentVersion[]> {
  const out: AgentVersion[] = []
  await Promise.all(
    (Object.keys(AGENT_PACKAGES) as AgentKind[]).map(async (agent) => {
      const pkg = AGENT_PACKAGES[agent]!
      const bin = whichFresh(ADAPTERS[agent].binary)
      if (!bin) return
      let argv: string[]
      try {
        argv = resolveArgv([ADAPTERS[agent].binary])
      } catch {
        return
      }
      const real = (p: string) => {
        try {
          return realpathSync(p)
        } catch {
          return p
        }
      }
      const owner = ownerOf([real(bin), ...argv.map(real)], pkg)
      const [installed, registryLatest] = await Promise.all([versionOf(argv), latestOf(pkg)])
      // Newer than the package's latest: it isn't (or no longer is) what this agent ships as, so
      // its latest release is unknown.
      const latest = installed && registryLatest && compareVersions(installed, registryLatest) > 0 ? null : registryLatest
      const outdated = Boolean(installed && latest && compareVersions(installed, latest) < 0)
      const cmd = updateCommand(owner, pkg)
      out.push({ agent, installed, latest, outdated, owner, path: bin, update: cmd ? cmd.join(" ") : (OWN_UPDATE[agent] ?? null) })
    }),
  )
  return out.sort((a, b) => a.agent.localeCompare(b.agent))
}
