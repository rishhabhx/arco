/**
 * what an agent is given of a chat it didn't see all of. one new to the chat (or on another account, whose
 * conversation it can't open) is given the conversation so far, as arco kept it; one coming back to its own
 * conversation is given only what it missed: what the user and the other agents said and did since its last turn.
 * long ones keep the latest that fit (and, for a new agent, the first message), and say by number what was left out,
 * which the agent reads with read_conversation (readConversation, through chat.read). then the user's new message.
 */
import { adapterFor } from "../agents/adapters.ts"
import type { AgentKind } from "../types.ts"
import type { ChatItem } from "./types.ts"

/** about 15k tokens: room for a long conversation, without crowding out the work. */
export const TAKEOVER_BUDGET = 60_000
/** what read_conversation returns at most at once, about 10k tokens. */
export const READ_BUDGET = 40_000

/** an agent's own conversation in a chat: its agent and account (another account's it can't open). */
export const conversationKey = (agent: AgentKind, accountId: string | null) => `${agent}|${accountId ?? ""}`

/** an item as the next agent reads it; null for what isn't part of the conversation (thinking, turns, notes). */
export function itemLine(i: ChatItem): string | null {
  switch (i.kind) {
    case "user":
      return `[user] ${i.text}`
    case "assistant":
      return i.text.trim() ? `[${adapterFor(i.agent).label}${i.model ? ` · ${i.model}` : ""}] ${i.text}` : null
    case "tool":
      return `[tool ${i.name}${i.title ? `: ${i.title}` : ""} → ${i.status}]${i.output ? `\n${i.output.slice(-300)}` : ""}`
    case "approval":
      return `[the user ${i.status === "allowed" ? "allowed" : i.status === "denied" ? "refused" : "was asked about"} ${i.tool}: ${i.detail}]`
    case "notice":
      return i.tone === "switch" || i.tone === "session" ? `[${i.text}]` : null
    default:
      return null
  }
}

/** what was said and done, as the chat numbers its items (from 1). */
interface Line {
  n: number
  text: string
  /** said or done by the user or an agent, not only a note of arco's. */
  said: boolean
}

function lines(items: ChatItem[], from: number, to: number, skip?: (i: ChatItem) => boolean): Line[] {
  const out: Line[] = []
  for (let i = Math.max(0, from); i < Math.min(items.length, to); i++) {
    const it = items[i]!
    // what an edit set aside, and messages taken back from the queue, were never part of it.
    if (it.rewound || it.withdrawn || skip?.(it)) continue
    const text = itemLine(it)
    if (text) out.push({ n: i + 1, text, said: it.kind !== "notice" })
  }
  return out
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`

/** the latest lines that fit in the budget (and the first, with keepFirst); what's left out is said by number. */
function fit(all: Line[], budget: number, keepFirst: boolean): string {
  const start = keepFirst && all.length ? 1 : 0
  let used = start ? all[0]!.text.length : 0
  let cut = all.length
  while (cut > start && used + all[cut - 1]!.text.length <= budget) used += all[--cut]!.text.length
  const out = start ? [all[0]!.text] : []
  if (cut > start) {
    const a = all[start]!.n
    const b = all[cut - 1]!.n
    out.push(
      `[${plural(cut - start, "earlier message")} left out (${a === b ? `#${a}` : `#${a} to #${b}`} of this chat): read_conversation reads them]`,
    )
  }
  for (let i = cut; i < all.length; i++) out.push(all[i]!.text)
  return out.join("\n\n")
}

/** why an agent is given a conversation it hasn't seen in its own: what it's told first. */
const TAKEOVER_INTRO = {
  takeover:
    "You're taking over a conversation the user was having in arco with another agent (or on another account). arco kept it; here it is, oldest first. Go on from where it is: don't redo what's done, and answer the user's new message below.",
  edit: "The user went back in this arco conversation and changed one of their earlier messages, so it goes on from there: here's the conversation before that message, oldest first (what came after it was set aside; don't rely on it). Answer the user's message below, which replaces the one they changed.",
  fork: "This conversation was forked in arco from another of the user's chats, at one of its replies: here it is up to that reply, oldest first. The other chat goes on separately. Go on from here, and answer the user's new message below.",
} as const

export type TakeoverWhy = keyof typeof TAKEOVER_INTRO

/** the conversation so far and the new message, for an agent taking it over (or going on after an edit or a fork). */
export function takeoverPrompt(
  items: ChatItem[],
  text: string,
  budget = TAKEOVER_BUDGET,
  why: TakeoverWhy = "takeover",
): string {
  return [
    TAKEOVER_INTRO[why],
    "<conversation>",
    fit(lines(items, 0, items.length), budget, true),
    "</conversation>",
    "The user's new message:",
    text,
  ].join("\n\n")
}

/**
 * for an agent coming back to its own conversation, which saw the chat up to `seen` (a count of items): what it
 * missed since, without what its own turns said and did, and the new message. null when nothing was said meanwhile
 * (only arco's notes): the message goes as it is.
 */
export function catchUpPrompt(
  items: ChatItem[],
  seen: number,
  key: string,
  text: string,
  budget = TAKEOVER_BUDGET,
): string | null {
  const missed = lines(items, seen, items.length, (i) => i.by === key)
  if (!missed.some((l) => l.said)) return null
  return [
    "While you were away, the user went on with this conversation in arco with another agent (or on another account). Here's what was said and done since your last turn, oldest first. Go on from there: don't redo what's done, and answer the user's new message below.",
    "<since-your-last-turn>",
    fit(missed, budget, false),
    "</since-your-last-turn>",
    "The user's new message:",
    text,
  ].join("\n\n")
}

/**
 * read_conversation: the chat's items from `from` to `to` (numbers from 1, both included; all by default), or those
 * of them that mention `query`, numbered, as much as READ_BUDGET holds, and where to go on from when there's more.
 */
export function readConversation(
  items: ChatItem[],
  p: { from?: number | null; to?: number | null; query?: string | null },
  budget = READ_BUDGET,
): string {
  const total = items.length
  if (!total) return "This chat has nothing in it yet."
  const num = (v: unknown, dflt: number) => (typeof v === "number" && Number.isFinite(v) ? Math.trunc(v) : dflt)
  const from = Math.min(Math.max(num(p.from, 1), 1), total)
  const to = Math.min(Math.max(num(p.to, total), from), total)
  const query = typeof p.query === "string" ? p.query.trim() : ""
  let found = lines(items, from - 1, to)
  if (query) found = found.filter((l) => l.text.toLowerCase().includes(query.toLowerCase()))
  const range = from === to ? `#${from}` : `#${from} to #${to}`
  if (!found.length) return query ? `Nothing in ${range} mentions "${query}".` : `Nothing was said in ${range}.`
  const out = [`This chat has ${plural(total, "item")}. ${range}${query ? `, mentioning "${query}"` : ""}:`]
  let used = 0
  for (const l of found) {
    const line = `#${l.n} ${l.text}`
    if (used && used + line.length > budget) {
      out.push(`[there's more: read_conversation from ${l.n}${query ? " with the same query" : ""}]`)
      break
    }
    out.push(line.length > budget ? `${line.slice(0, budget)}…` : line)
    used += line.length
  }
  return out.join("\n\n")
}
