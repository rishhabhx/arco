/**
 * a chat's items on disk: ~/.arco/chats/<session>.jsonl, one JSON line per item as it was finished. an item written
 * again (a tool call that ended, an approval answered) is a newer line with the same id, and replaces the older one
 * where it stood when the chat is read. replies still being written aren't written until they end.
 */
import path from "node:path"
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs"
import { paths } from "../platform/paths.ts"
import type { ChatItem } from "./types.ts"

export const chatFile = (sessionId: string) => path.join(paths.home, "chats", `${sessionId}.jsonl`)

/** the chat's items in the order they were first said, each as it was last written. */
export function readChat(file: string): ChatItem[] {
  if (!existsSync(file)) return []
  const items: ChatItem[] = []
  const at = new Map<string, number>()
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue
    let item: ChatItem
    try {
      item = JSON.parse(line)
    } catch {
      continue // a line cut short when the daemon stopped
    }
    const i = at.get(item.id)
    if (i === undefined) {
      at.set(item.id, items.length)
      items.push(item)
    } else items[i] = item
  }
  return items
}

export function writeChatItem(file: string, item: ChatItem) {
  mkdirSync(path.dirname(file), { recursive: true })
  appendFileSync(file, JSON.stringify(item) + "\n")
}
