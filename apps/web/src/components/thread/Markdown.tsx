/**
 * an agent's markdown. while it streams, the text is split into blocks (at blank lines outside code fences) and
 * every block but the last is memoized: each delta re-parses only the block still growing.
 */
import { memo, useMemo } from "react"
import ReactMarkdown, { type Components } from "react-markdown"
import remarkGfm from "remark-gfm"
import { CodeBlock } from "./CodeBlock.tsx"

const components: Components = {
  pre: ({ children }) => <>{children}</>,
  code: ({ className, children }) => {
    const lang = /language-([\w+-]+)/.exec(className ?? "")?.[1]
    const text = String(children ?? "")
    if (!lang && !text.includes("\n")) return <code>{children}</code>
    return <CodeBlock code={text.replace(/\n$/, "")} lang={lang ?? "text"} />
  },
  a: ({ href, children }) => (
    <a href={href} target="_blank" rel="noreferrer noopener">
      {children}
    </a>
  ),
}

const Block = memo(function Block({ text }: { text: string }) {
  return (
    <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
      {text}
    </ReactMarkdown>
  )
})

/** splits markdown at blank lines that aren't inside a fenced code block. */
export function splitBlocks(text: string): string[] {
  const out: string[] = []
  let cur: string[] = []
  let fence: string | null = null
  for (const line of text.split("\n")) {
    const f = /^\s*(```+|~~~+)/.exec(line)?.[1]
    if (f) {
      if (!fence) fence = f
      else if (line.trim().startsWith(fence)) fence = null
    }
    if (!fence && line.trim() === "" && cur.length) {
      out.push(cur.join("\n"))
      cur = []
    } else cur.push(line)
  }
  if (cur.length) out.push(cur.join("\n"))
  return out
}

export function Markdown({ text, streaming }: { text: string; streaming?: boolean }) {
  const blocks = useMemo(() => (streaming ? splitBlocks(text) : [text]), [text, streaming])
  return (
    <div className="md break-words">
      {blocks.map((b, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: blocks only grow at the end
        <Block key={i} text={b} />
      ))}
    </div>
  )
}
