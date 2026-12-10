/**
 * what the chat view works out from a chat, apart from drawing it: a reply cut into blocks so only the one still being
 * written is drawn again, tool calls in a row folded into one line, the messages that mention what's being looked
 * for, the user's earlier messages to recall, and the mention being written at the cursor.
 */
import type { ChatItem } from "@arco/core/chat/types"

/**
 * markdown cut into blocks at blank lines outside fenced code, so a reply being written draws again only its last
 * block. text whose syntax reaches across blocks (link references, footnotes) stays whole.
 */
export function splitBlocks(text: string): string[] {
  if (/^\s{0,3}\[[^\]]+\]:\s/m.test(text) || /\[\^[^\]]+\]/.test(text)) return [text]
  const out: string[] = []
  let cur: string[] = []
  let fence: string | null = null
  for (const line of text.split("\n")) {
    const m = /^\s{0,3}(`{3,}|~{3,})/.exec(line)
    if (m) {
      if (fence === null) fence = m[1]![0]!.repeat(m[1]!.length)
      else if (m[1]!.startsWith(fence)) fence = null
    }
    if (fence === null && !line.trim() && cur.some((l) => l.trim())) {
      out.push(cur.join("\n"))
      cur = []
      continue
    }
    cur.push(line)
  }
  if (cur.length) out.push(cur.join("\n"))
  return out.length ? out : [text]
}

/** an item a chat hides: a message taken back from the queue, or what an edit set aside. */
export const hidden = (it: ChatItem) => Boolean(it.withdrawn || it.rewound)

/** a row the chat draws: one item, or several tool calls in a row folded into one. */
export type Row =
  | { type: "item"; index: number }
  | {
      type: "group"
      /** the first item's id: the group's own. */
      id: string
      indexes: number[]
      running: boolean
      failed: number
      /** each tool's name, with how many times in a row. */
      names: { name: string; times: number }[]
      /** what the last one does. */
      last: string
    }

const shortName = (n: string) => n.replace(/^mcp__(\w+?)__/, "$1 · ")

/**
 * the rows: tool calls (and the thinking between them) two or more in a row fold into a group, unless it's open;
 * zen leaves tool calls and thinking out altogether. what's hidden isn't drawn.
 */
export function rowsOf(items: readonly ChatItem[], opts: { zen: boolean; open: ReadonlySet<string> }): Row[] {
  const rows: Row[] = []
  let run: number[] = []
  const flush = () => {
    const tools = run.filter((i) => items[i]!.kind === "tool")
    if (tools.length >= 2 && !opts.open.has(items[run[0]!]!.id)) {
      const names: { name: string; times: number }[] = []
      for (const i of tools) {
        const n = shortName((items[i] as Extract<ChatItem, { kind: "tool" }>).name)
        if (names.at(-1)?.name === n) names.at(-1)!.times++
        else names.push({ name: n, times: 1 })
      }
      const lastTool = items[tools.at(-1)!] as Extract<ChatItem, { kind: "tool" }>
      rows.push({
        type: "group",
        id: items[run[0]!]!.id,
        indexes: run,
        running: tools.some((i) => (items[i] as Extract<ChatItem, { kind: "tool" }>).status === "running"),
        failed: tools.filter((i) => (items[i] as Extract<ChatItem, { kind: "tool" }>).status === "failed").length,
        names,
        last: lastTool.title || shortName(lastTool.name),
      })
    } else for (const i of run) rows.push({ type: "item", index: i })
    run = []
  }
  items.forEach((it, i) => {
    if (hidden(it)) return
    if (it.kind === "tool" || it.kind === "thinking") {
      if (opts.zen) return
      run.push(i)
      return
    }
    flush()
    rows.push({ type: "item", index: i })
  })
  flush()
  return rows
}

/** what an item says, as find looks through it. */
export function searchText(it: ChatItem): string {
  switch (it.kind) {
    case "user":
    case "assistant":
    case "thinking":
    case "notice":
      return it.text
    case "tool":
      return `${it.name} ${it.title} ${it.output ?? ""}`
    case "approval":
      return `${it.tool} ${it.detail}`
    default:
      return ""
  }
}

/** the items that mention `query` (any case), in order. */
export function findMatches(items: readonly ChatItem[], query: string): number[] {
  const q = query.trim().toLowerCase()
  if (!q) return []
  const out: number[] = []
  items.forEach((it, i) => {
    if (!hidden(it) && searchText(it).toLowerCase().includes(q)) out.push(i)
  })
  return out
}

/** the user's earlier messages, newest first, each once: what ↑ recalls. */
export function historyOf(items: readonly ChatItem[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]!
    if (it.kind !== "user" || it.withdrawn || seen.has(it.text)) continue
    seen.add(it.text)
    out.push(it.text)
  }
  return out
}

/** a mention being written: @ for a file or a session, # for a pull request; where it starts, and what's typed. */
export interface Mention {
  sigil: "@" | "#"
  start: number
  query: string
}

/** the mention the cursor is at the end of, if it is: @ or # after a space (or at the start), with no space since. */
export function mentionAt(text: string, cursor: number): Mention | null {
  const before = text.slice(0, cursor)
  const m = /(^|\s)([@#])([^\s@#]*)$/.exec(before)
  if (!m) return null
  return { sigil: m[2] as "@" | "#", start: before.length - m[3]!.length - 1, query: m[3]! }
}
