/** where skills live: the machine's skills, a project's, their lock files, and the agents' own skill folders. */
import path from "node:path"
import os from "node:os"
import { existsSync } from "node:fs"
import { geminiHome } from "../agents/antigravity.ts"
import type { SkillScope, SkillLink } from "./skill-model.ts"

// ---------------------------------------------------------------- where things are

/** ~/.agents (ARCO_AGENTS_DIR moves it; tests use that so they never touch the real one). */
export function agentsDir(): string {
  return process.env.ARCO_AGENTS_DIR || path.join(os.homedir(), ".agents")
}

export function globalSkillsDir(): string {
  return path.join(agentsDir(), "skills")
}

export function globalLockPath(): string {
  const xdg = process.env.XDG_STATE_HOME
  return xdg ? path.join(xdg, "skills", ".skill-lock.json") : path.join(agentsDir(), ".skill-lock.json")
}

export function projectLockPath(root: string): string {
  return path.join(root, "skills-lock.json")
}

export function projectSkillsDir(root: string): string {
  return path.join(root, ".agents", "skills")
}

export function claudeHome(): string {
  return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude")
}

/** folders that get a link to each skill, for agents that don't read the shared folder there. */
export function linkTargets(
  scope: SkillScope,
  root: string | null,
  claudeProfiles: { account: string; dir: string }[],
): { agent: SkillLink["agent"]; account: string | null; dir: string }[] {
  const out: { agent: SkillLink["agent"]; account: string | null; dir: string }[] = []
  // only for an agent that's set up here: a folder arco would otherwise create for nothing.
  const claudeHere = existsSync(claudeHome())
  if (scope === "project") {
    if (root && claudeHere) out.push({ agent: "claude", account: null, dir: path.join(root, ".claude", "skills") })
    return out
  }
  if (claudeHere) out.push({ agent: "claude", account: null, dir: path.join(claudeHome(), "skills") })
  for (const p of claudeProfiles) out.push({ agent: "claude", account: p.account, dir: path.join(p.dir, "skills") })
  if (existsSync(geminiHome()))
    out.push({ agent: "antigravity", account: null, dir: path.join(geminiHome(), "config", "skills") })
  return out
}
