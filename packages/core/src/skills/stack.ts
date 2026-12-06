/**
 * What a project is built with, read from its manifests (package.json, pyproject.toml,
 * requirements.txt, Cargo.toml, go.mod, pubspec.yaml) and a few telling files, as words to find
 * skills by. Each says where it was seen, so a suggestion can say why.
 */
import path from "node:path"
import { existsSync, readdirSync, readFileSync } from "node:fs"

export interface StackSignal {
  /** A word to look for skills by, e.g. "supabase". */
  topic: string
  /** Where it was seen, e.g. "package.json: @supabase/supabase-js". */
  why: string
}

// npm packages (exact name or scope) and the topics they mean.
const NPM: [RegExp, string[]][] = [
  [/^next$/, ["next.js", "react"]],
  [/^react$/, ["react"]],
  [/^(vue|nuxt)$/, ["vue"]],
  [/^(svelte|@sveltejs\/kit)$/, ["svelte"]],
  [/^@angular\/core$/, ["angular"]],
  [/^(expo|react-native)$/, ["expo", "react-native"]],
  [/^@supabase\//, ["supabase", "postgres"]],
  [/^(stripe|@stripe\/.+)$/, ["stripe"]],
  [/^(firebase|firebase-admin)$/, ["firebase"]],
  [/^(wrangler|@cloudflare\/.+)$/, ["cloudflare"]],
  [/^(remotion|@remotion\/.+)$/, ["remotion"]],
  [/^(prisma|@prisma\/client)$/, ["prisma"]],
  [/^drizzle-orm$/, ["drizzle"]],
  [/^tailwindcss$/, ["tailwind"]],
  [/^(playwright|@playwright\/test)$/, ["playwright"]],
  [/^(ai|@ai-sdk\/.+)$/, ["ai-sdk"]],
  [/^@anthropic-ai\/sdk$/, ["claude-api"]],
  [/^openai$/, ["openai"]],
  [/^@modelcontextprotocol\/sdk$/, ["mcp"]],
  [/^@azure\//, ["azure"]],
  [/^@aws-sdk\//, ["aws"]],
  [/^@google-cloud\//, ["google-cloud"]],
  [/^three$/, ["three.js"]],
  [/^hono$/, ["hono"]],
  [/^convex$/, ["convex"]],
  [/^@clerk\//, ["clerk"]],
  [/^better-auth$/, ["better-auth"]],
]

// Python packages and their topics.
const PY: [RegExp, string[]][] = [
  [/^django$/, ["django"]],
  [/^fastapi$/, ["fastapi"]],
  [/^flask$/, ["flask"]],
  [/^(torch|tensorflow|jax)$/, ["machine-learning"]],
  [/^(transformers|huggingface[-_]hub|datasets)$/, ["huggingface"]],
  [/^anthropic$/, ["claude-api"]],
  [/^openai$/, ["openai"]],
  [/^langchain/, ["langchain"]],
  [/^pandas$/, ["data-analysis"]],
  [/^streamlit$/, ["streamlit"]],
]

function readJson(file: string): any {
  try {
    return JSON.parse(readFileSync(file, "utf8"))
  } catch {
    return null
  }
}

function readText(file: string): string {
  try {
    return readFileSync(file, "utf8")
  } catch {
    return ""
  }
}

/** The topics a project's files point to, each once, with the first place it was seen. */
export function detectStack(root: string): StackSignal[] {
  const out: StackSignal[] = []
  const add = (topic: string, why: string) => {
    if (!out.some((s) => s.topic === topic)) out.push({ topic, why })
  }
  // Manifests at the root and one level down (a monorepo's packages, a backend/ and frontend/).
  const dirs = [root]
  try {
    for (const e of readdirSync(root, { withFileTypes: true })) {
      if (
        e.isDirectory() &&
        !e.name.startsWith(".") &&
        !["node_modules", "dist", "build", "vendor", "target"].includes(e.name)
      )
        dirs.push(path.join(root, e.name))
    }
  } catch {}
  for (const dir of dirs) {
    const rel = (f: string) => path.relative(root, path.join(dir, f)).split(path.sep).join("/")
    const pkg = readJson(path.join(dir, "package.json"))
    if (pkg) {
      const deps = Object.keys({ ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) })
      for (const d of deps)
        for (const [re, topics] of NPM) if (re.test(d)) for (const t of topics) add(t, `${rel("package.json")}: ${d}`)
      if (deps.includes("typescript")) add("typescript", `${rel("package.json")}: typescript`)
    }
    const py = [readText(path.join(dir, "requirements.txt")), readText(path.join(dir, "pyproject.toml"))].join("\n")
    if (py.trim()) {
      add("python", existsSync(path.join(dir, "pyproject.toml")) ? rel("pyproject.toml") : rel("requirements.txt"))
      for (const m of py.matchAll(/^\s*["']?([A-Za-z0-9_.-]+)/gm)) {
        const name = m[1]!.toLowerCase()
        for (const [re, topics] of PY)
          if (re.test(name))
            for (const t of topics)
              add(
                t,
                `${rel(existsSync(path.join(dir, "pyproject.toml")) ? "pyproject.toml" : "requirements.txt")}: ${name}`,
              )
      }
    }
    if (existsSync(path.join(dir, "Cargo.toml"))) add("rust", rel("Cargo.toml"))
    if (existsSync(path.join(dir, "go.mod"))) add("go", rel("go.mod"))
    if (existsSync(path.join(dir, "pubspec.yaml"))) add("flutter", rel("pubspec.yaml"))
    if (existsSync(path.join(dir, "Dockerfile"))) add("docker", rel("Dockerfile"))
    if (existsSync(path.join(dir, "vercel.json")) || existsSync(path.join(dir, ".vercel")))
      add("vercel", existsSync(path.join(dir, "vercel.json")) ? rel("vercel.json") : rel(".vercel"))
    if (existsSync(path.join(dir, "wrangler.toml")) || existsSync(path.join(dir, "wrangler.jsonc")))
      add("cloudflare", rel("wrangler.toml"))
    const manifest = readJson(path.join(dir, "manifest.json"))
    if (manifest?.manifest_version) add("chrome-extensions", rel("manifest.json"))
    if (existsSync(path.join(dir, "index.html"))) add("web", rel("index.html"))
  }
  try {
    if (readdirSync(root).some((f) => f.endsWith(".tf"))) add("terraform", "*.tf")
  } catch {}
  if (existsSync(path.join(root, ".github", "workflows"))) add("github-actions", ".github/workflows")
  // A web front end: the platform's own guidance applies.
  if (out.some((s) => ["react", "vue", "svelte", "angular", "next.js", "web"].includes(s.topic)))
    add("web", out.find((s) => ["react", "vue", "svelte", "angular", "next.js"].includes(s.topic))?.why ?? "index.html")
  return out
}
