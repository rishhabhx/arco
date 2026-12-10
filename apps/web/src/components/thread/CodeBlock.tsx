/** a code block: its language, a copy button, and syntax colours (shiki, loaded on first use, light and dark). */
import { Check, Copy } from "lucide-react"
import { useEffect, useLayoutEffect, useRef, useState } from "react"

import type { HighlighterCore, LanguageRegistration } from "@shikijs/core"

// a curated set of languages, each its own chunk loaded on first use: the full set is hundreds of files.
const LANGS: Record<string, () => Promise<{ default: LanguageRegistration[] }>> = {
  bash: () => import("@shikijs/langs/bash"),
  c: () => import("@shikijs/langs/c"),
  cpp: () => import("@shikijs/langs/cpp"),
  csharp: () => import("@shikijs/langs/csharp"),
  css: () => import("@shikijs/langs/css"),
  diff: () => import("@shikijs/langs/diff"),
  dockerfile: () => import("@shikijs/langs/dockerfile"),
  go: () => import("@shikijs/langs/go"),
  html: () => import("@shikijs/langs/html"),
  java: () => import("@shikijs/langs/java"),
  javascript: () => import("@shikijs/langs/javascript"),
  json: () => import("@shikijs/langs/json"),
  jsx: () => import("@shikijs/langs/jsx"),
  kotlin: () => import("@shikijs/langs/kotlin"),
  markdown: () => import("@shikijs/langs/markdown"),
  php: () => import("@shikijs/langs/php"),
  powershell: () => import("@shikijs/langs/powershell"),
  python: () => import("@shikijs/langs/python"),
  ruby: () => import("@shikijs/langs/ruby"),
  rust: () => import("@shikijs/langs/rust"),
  sql: () => import("@shikijs/langs/sql"),
  swift: () => import("@shikijs/langs/swift"),
  toml: () => import("@shikijs/langs/toml"),
  tsx: () => import("@shikijs/langs/tsx"),
  typescript: () => import("@shikijs/langs/typescript"),
  yaml: () => import("@shikijs/langs/yaml"),
}

let shiki: Promise<HighlighterCore> | null = null
function highlighter(): Promise<HighlighterCore> {
  // the JavaScript regex engine: the WebAssembly one would need the page's policy to allow wasm.
  shiki ??= Promise.all([
    import("@shikijs/core"),
    import("@shikijs/engine-javascript"),
    import("@shikijs/themes/github-light"),
    import("@shikijs/themes/github-dark"),
  ]).then(([core, engine, light, dark]) =>
    core.createHighlighterCore({
      themes: [light.default, dark.default],
      langs: [],
      engine: engine.createJavaScriptRegexEngine(),
    }),
  )
  return shiki
}

const ALIAS: Record<string, string> = {
  sh: "bash",
  shell: "bash",
  zsh: "bash",
  console: "bash",
  js: "javascript",
  mjs: "javascript",
  ts: "typescript",
  py: "python",
  yml: "yaml",
  rs: "rust",
  md: "markdown",
  ps1: "powershell",
  cs: "csharp",
  "c++": "cpp",
  docker: "dockerfile",
  rb: "ruby",
  kt: "kotlin",
}
const cache = new Map<string, string>()

async function render(code: string, lang: string): Promise<string | null> {
  const key = `${lang}\0${code}`
  const hit = cache.get(key)
  if (hit) return hit
  const l = ALIAS[lang] ?? lang
  const load = LANGS[l]
  if (!load) return null
  const h = await highlighter()
  if (!h.getLoadedLanguages().includes(l)) await h.loadLanguage((await load()).default)
  const html = h.codeToHtml(code, {
    lang: l,
    themes: { light: "github-light", dark: "github-dark" },
    defaultColor: "light",
  })
  if (cache.size > 300) cache.clear()
  cache.set(key, html)
  return html
}

export function CopyButton({ text, className }: { text: string; className?: string }) {
  const [done, setDone] = useState(false)
  return (
    <button
      type="button"
      onClick={() => {
        void navigator.clipboard?.writeText(text)
        setDone(true)
        setTimeout(() => setDone(false), 1200)
      }}
      className={`inline-flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground ${className ?? ""}`}
      aria-label="Copy"
    >
      {done ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
    </button>
  )
}

/** shiki's markup (it escapes the code), set as the element's content. */
function Highlighted({ html }: { html: string }) {
  const el = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (el.current) el.current.innerHTML = html
  }, [html])
  return (
    <div ref={el} className="overflow-x-auto p-3 font-mono text-[12.5px] leading-relaxed [&_pre]:!bg-transparent" />
  )
}

export function CodeBlock({ code, lang }: { code: string; lang: string }) {
  const [html, setHtml] = useState<string | null>(() => cache.get(`${lang}\0${code}`) ?? null)
  useEffect(() => {
    if (lang === "text" || code.length > 60_000) return
    let live = true
    const t = setTimeout(() => {
      render(code, lang).then(
        (h) => live && setHtml(h),
        () => {},
      )
    }, 120)
    return () => {
      live = false
      clearTimeout(t)
    }
  }, [code, lang])
  return (
    <div className="group/code relative overflow-hidden rounded-lg border bg-code">
      <div className="flex h-8 items-center justify-between border-b px-3 text-xs text-muted-foreground">
        <span className="font-mono">{lang}</span>
        <CopyButton text={code} />
      </div>
      {html ? (
        <Highlighted html={html} />
      ) : (
        <pre className="overflow-x-auto p-3 font-mono text-[12.5px] leading-relaxed">{code}</pre>
      )}
    </div>
  )
}
