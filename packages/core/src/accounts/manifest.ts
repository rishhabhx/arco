/**
 * the models arco offers where an agent doesn't list its own (Claude Code's aliases, fallback
 * effort levels), from a manifest: the copy arco was built with, or a newer one fetched from the
 * published package (arco settings models --refresh, and daily by the daemon). the newer
 * updatedAt wins, so a model added after a release needs no release.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import bundled from "../../../../assets/models.json" with { type: "json" }
import { ensureDir, paths } from "../platform/paths.ts"
import { NPM_PACKAGE } from "../platform/release.ts"

export interface ModelManifest {
  updatedAt: string
  agents: Record<string, { models?: { id: string; label?: string }[]; efforts?: string[] }>
}

/** where a newer manifest comes from (ARCO_MODELS_URL for tests). */
export function manifestUrl() {
  return process.env.ARCO_MODELS_URL ?? `https://cdn.jsdelivr.net/npm/${NPM_PACKAGE}@latest/assets/models.json`
}

const cacheFile = () => path.join(paths.home, "models.json")

/** a manifest as given, checked; null when it isn't one. */
export function checkManifest(j: unknown): ModelManifest | null {
  const m = j as ModelManifest
  if (
    !m ||
    typeof m !== "object" ||
    typeof m.updatedAt !== "string" ||
    !Number.isFinite(Date.parse(m.updatedAt)) ||
    !m.agents ||
    typeof m.agents !== "object"
  )
    return null
  for (const a of Object.values(m.agents)) {
    if (!a || typeof a !== "object") return null
    if (
      a.models !== undefined &&
      !(Array.isArray(a.models) && a.models.every((x) => x && typeof x.id === "string" && /^[\w.:@/-]+$/.test(x.id)))
    )
      return null
    if (
      a.efforts !== undefined &&
      !(Array.isArray(a.efforts) && a.efforts.every((e) => typeof e === "string" && /^[\w-]+$/.test(e)))
    )
      return null
  }
  return m
}

const newer = (a: ModelManifest, b: ModelManifest | null) =>
  b && Date.parse(b.updatedAt) > Date.parse(a.updatedAt) ? b : a

/** the manifest in use: the bundled one, or the fetched one when it's newer. */
export function modelManifest(): ModelManifest {
  const base = checkManifest(bundled)!
  if (!existsSync(cacheFile())) return base
  try {
    return newer(base, checkManifest(JSON.parse(readFileSync(cacheFile(), "utf8"))))
  } catch {
    return base
  }
}

/** fetches the published manifest and keeps it when it's newer than the one in use. */
export async function refreshModelManifest(): Promise<{ updatedAt: string; changed: boolean; from: string }> {
  const url = manifestUrl()
  const before = modelManifest()
  const r = await fetch(url, { signal: AbortSignal.timeout(10_000) })
  if (!r.ok) throw new Error(`${url}: ${r.status} ${r.statusText}`)
  const got = checkManifest(await r.json())
  if (!got) throw new Error(`${url} isn't a model manifest.`)
  const changed = Date.parse(got.updatedAt) > Date.parse(before.updatedAt)
  if (changed) {
    ensureDir(paths.home)
    writeFileSync(cacheFile(), JSON.stringify(got, null, 2))
  }
  return { updatedAt: changed ? got.updatedAt : before.updatedAt, changed, from: url }
}
