/**
 * moving a conversation to another account of the same provider: its record (Claude Code's
 * transcript, Codex's rollout: one file each) is copied into the other account's profile, where
 * the agent resumes it by id. Codex won't resume a thread under another model provider than the
 * one it was recorded with, so a rollout moving between a gateway account and another one is
 * copied as if recorded with the new account's provider. the copied bytes are remembered in
 * carried.jsonl, so activity counts each turn once, for the account that did it.
 */
import path from "node:path"
import {
  appendFileSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { parse as parseToml } from "smol-toml"
import { ensureDir, paths } from "../platform/paths.ts"
import { ArcoError } from "../protocol.ts"
import { GATEWAYS } from "./gateways.ts"
import type { AccountInfo, AccountProvider } from "../types.ts"
import { agentHome } from "./accounts.ts"

/** providers whose conversations arco can move to another account: one record file each. */
export const CARRY_PROVIDERS: AccountProvider[] = ["claude", "codex"]

/** a conversation's record file under an agent's home, or null. */
export function findConversation(provider: AccountProvider, home: string, nativeId: string): string | null {
  const dirs = (dir: string) => {
    try {
      return readdirSync(dir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
    } catch {
      return []
    }
  }
  if (provider === "claude") {
    for (const slug of dirs(path.join(home, "projects"))) {
      const f = path.join(home, "projects", slug, `${nativeId}.jsonl`)
      if (existsSync(f)) return f
    }
    return null
  }
  if (provider === "codex") {
    // sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl, newest first.
    const want = `-${nativeId}.jsonl`
    const desc = (xs: string[]) => xs.sort().reverse()
    const root = path.join(home, "sessions")
    for (const y of desc(dirs(root)))
      for (const m of desc(dirs(path.join(root, y))))
        for (const d of desc(dirs(path.join(root, y, m)))) {
          const day = path.join(root, y, m, d)
          try {
            const f = readdirSync(day).find((n) => n.endsWith(want))
            if (f) return path.join(day, f)
          } catch {}
        }
    return null
  }
  return null
}

/**
 * the model provider an account's Codex runs with: its gateway's, else what its config.toml says,
 * else Codex's own default (openai).
 */
export function codexProviderOf(acc: AccountInfo): string {
  if (acc.gateway) return GATEWAYS[acc.gateway].codexProvider
  try {
    const cfg = parseToml(readFileSync(path.join(agentHome(acc)!, "config.toml"), "utf8")) as {
      model_provider?: unknown
    }
    if (typeof cfg.model_provider === "string" && cfg.model_provider) return cfg.model_provider
  } catch {}
  return "openai"
}

/**
 * a Codex rollout as if recorded with another model provider: the provider it names as the session
 * starts (session_meta) and each time its settings are applied (thread_settings_applied).
 */
function setCodexProvider(file: string, provider: string) {
  const lines = readFileSync(file, "utf8").split("\n")
  let changed = false
  const out = lines.map((line) => {
    if (!line.includes("model_provider")) return line
    let j: any
    try {
      j = JSON.parse(line)
    } catch {
      return line
    }
    if (j?.type === "session_meta" && j.payload && j.payload.model_provider !== provider)
      j.payload.model_provider = provider
    else if (j?.payload?.thread_settings?.model_provider_id && j.payload.thread_settings.model_provider_id !== provider)
      j.payload.thread_settings.model_provider_id = provider
    else return line
    changed = true
    return JSON.stringify(j)
  })
  if (changed) writeFileSync(file, out.join("\n"))
}

/** bytes of a record file that were copied in from another account: activity skips them. */
export interface Carried {
  file: string
  from: number
  to: number
}

/**
 * copy a conversation's record from one account's home into another's, at the same place, so the
 * agent there resumes it. a copy already there (the conversation was on this account before) is
 * replaced; only the part it didn't have counts as carried.
 */
export function carryConversation(p: {
  provider: AccountProvider
  source: string
  fromHome: string
  toHome: string
  codexProvider?: string | null
}): Carried {
  const rel = path.relative(p.fromHome, p.source)
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel))
    throw new ArcoError("invalid_state", `${p.source} is not inside ${p.fromHome}.`)
  const target = path.join(p.toHome, rel)
  if (path.resolve(target) === path.resolve(p.source))
    throw new ArcoError("invalid_state", "Both accounts keep their conversations in the same folder.")
  const before = existsSync(target) ? statSync(target).size : 0
  mkdirSync(path.dirname(target), { recursive: true })
  copyFileSync(p.source, target)
  if (p.provider === "codex" && p.codexProvider) setCodexProvider(target, p.codexProvider)
  // Claude Code keeps a conversation's sub-agent transcripts and large tool results beside it.
  if (p.provider === "claude") {
    const side = p.source.replace(/\.jsonl$/, "")
    if (existsSync(side) && statSync(side).isDirectory())
      cpSync(side, target.replace(/\.jsonl$/, ""), { recursive: true, force: true })
  }
  const size = statSync(target).size
  return { file: target, from: before <= size ? before : 0, to: size }
}

const carriedFile = () => path.join(paths.home, "carried.jsonl")

export function recordCarried(c: Carried, about: { sessionId: string; fromAccount: string; toAccount: string }) {
  ensureDir(paths.home)
  appendFileSync(carriedFile(), JSON.stringify({ ...c, ...about, at: Date.now() }) + "\n")
}

/** every carried range, by record file (resolved; without case on Windows). */
export function loadCarried(): Map<string, [number, number][]> {
  const m = new Map<string, [number, number][]>()
  let text = ""
  try {
    text = readFileSync(carriedFile(), "utf8")
  } catch {
    return m
  }
  for (const line of text.split("\n")) {
    try {
      const c = JSON.parse(line) as Carried
      if (typeof c.file !== "string" || !(c.to > c.from)) continue
      const k = recordKey(c.file)
      const list = m.get(k) ?? []
      list.push([c.from, c.to])
      m.set(k, list)
    } catch {}
  }
  return m
}

export function recordKey(file: string) {
  const r = path.resolve(file)
  return process.platform === "win32" ? r.toLowerCase() : r
}
