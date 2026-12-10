/**
 * the web app (apps/web) as arco serve serves it: from the executable, which embeds its build (scripts/build.ts
 * puts apps/web/dist/arco-web in compile.assets), or from that folder when arco runs from source. a path that
 * isn't a file is the app's own route, answered with index.html.
 */
import path from "node:path"
import { existsSync, statSync } from "node:fs"

const DIR = "arco-web"
const SOURCE = path.resolve(import.meta.dir, "../../../../apps/web/dist", DIR)

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
}

/**
 * what the app's pages may do: load only what arco serves, talk to any host (a device's hosts are on other
 * addresses), never be framed. xterm sets inline styles.
 */
export const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  "connect-src 'self' http: https: ws: wss:",
  "worker-src 'self'",
  "manifest-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ")

let embedded: Map<string, Blob> | null = null
function embeddedFiles(): Map<string, Blob> {
  if (embedded) return embedded
  embedded = new Map()
  for (const f of Bun.embeddedFiles as (Blob & { name: string })[]) {
    const name = f.name.replace(/\\/g, "/")
    const i = name.indexOf(`${DIR}/`)
    if (i >= 0) embedded.set(name.slice(i + DIR.length + 1), f)
  }
  return embedded
}

function find(rel: string, dir: string): Blob | null {
  const e = embeddedFiles()
  if (e.size) return e.get(rel) ?? null
  const file = path.join(dir, rel)
  if (!file.startsWith(dir + path.sep)) return null
  return existsSync(file) && statSync(file).isFile() ? Bun.file(file) : null
}

/** whether the web app is here at all (embedded, or built beside the source). */
export function webAppAvailable(): boolean {
  return embeddedFiles().size > 0 || existsSync(path.join(SOURCE, "index.html"))
}

/**
 * the app's file for a request path, or index.html for one of its routes; null when the app isn't here. dir: where
 * its build is when arco runs from source (tests give their own).
 */
export function webAppResponse(pathname: string, dir = SOURCE): Response | null {
  let rel: string
  try {
    rel = decodeURIComponent(pathname).replace(/^\/+/, "")
  } catch {
    return null
  }
  if (rel.includes("..") || rel.includes("\0")) return null
  let file = rel ? find(rel, dir) : null
  let name = rel
  // a route of the app (no extension): its page.
  if (!file && !path.extname(rel)) {
    file = find("index.html", dir)
    name = "index.html"
  }
  if (!file) return null
  const hashed = name.startsWith("assets/")
  return new Response(file, {
    headers: {
      "content-type": TYPES[path.extname(name)] ?? "application/octet-stream",
      "cache-control": hashed ? "public, max-age=31536000, immutable" : "no-cache",
      "content-security-policy": CSP,
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    },
  })
}
