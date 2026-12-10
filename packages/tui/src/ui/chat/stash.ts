/**
 * prompts put aside to send later (ctrl+s in a chat's box), newest first, kept between runs in ~/.arco/stash.json,
 * and what was being written in each chat when the screen moved on, kept while arco runs.
 */
import path from "node:path"
import { readFileSync, writeFileSync } from "node:fs"
import { paths } from "@arco/core/platform/paths"

export interface Stashed {
  text: string
  at: number
}

/** the most kept: the oldest go. */
const MAX = 100

export const stashFile = () => path.join(paths.home, "stash.json")

export function loadStash(file = stashFile()): Stashed[] {
  try {
    const v = JSON.parse(readFileSync(file, "utf8"))
    return Array.isArray(v) ? v.filter((x) => typeof x?.text === "string" && x.text.trim()) : []
  } catch {
    return []
  }
}

function save(list: Stashed[], file: string) {
  try {
    writeFileSync(file, JSON.stringify(list.slice(0, MAX), null, 2) + "\n")
  } catch {
    // a stash that can't be written is lost when arco closes; writing goes on.
  }
}

/** puts a prompt aside (the same one again moves to the top). */
export function stashPush(text: string, file = stashFile()): Stashed[] {
  const t = text.trim()
  const list = [{ text: t, at: Date.now() }, ...loadStash(file).filter((x) => x.text !== t)]
  save(list, file)
  return list
}

/** takes one out (restored, or thrown away). */
export function stashTake(index: number, file = stashFile()): Stashed[] {
  const list = loadStash(file)
  list.splice(index, 1)
  save(list, file)
  return list
}

/** what was being written in each chat (by session), while arco runs. */
export const drafts = new Map<string, string>()
