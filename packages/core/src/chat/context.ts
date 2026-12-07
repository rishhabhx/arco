/**
 * what an agent is given when it takes a chat over from another agent (or another account, whose conversation it
 * can't open): the conversation so far, as arco kept it, then the user's new message. long conversations keep their
 * first message and as much of the latest as fits: the rest is said to be left out.
 */
import { adapterFor } from "../agents/adapters.ts"
import type { ChatItem } from "./types.ts"

/** about 15k tokens: room for a long conversation, without crowding out the work. */
export const TAKEOVER_BUDGET = 60_000

function line(i: ChatItem): string | null {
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

/** the conversation so far and the new message, for an agent taking it over. */
export function takeoverPrompt(items: ChatItem[], text: string, budget = TAKEOVER_BUDGET): string {
  const lines = items.map(line).filter((l): l is string => Boolean(l))
  const kept: string[] = []
  let used = 0
  // the latest first, until the budget's spent; the first message always stays.
  for (let i = lines.length - 1; i >= 1; i--) {
    if (used + lines[i]!.length > budget) break
    kept.unshift(lines[i]!)
    used += lines[i]!.length
  }
  const dropped = lines.length - 1 - kept.length
  const body = [
    ...(lines.length ? [lines[0]!] : []),
    ...(dropped > 0 ? [`[${dropped} earlier message${dropped === 1 ? "" : "s"} left out]`] : []),
    ...kept,
  ].join("\n\n")
  return [
    "You're taking over a conversation the user was having in arco with another agent (or on another account). arco kept it; here it is, oldest first. Go on from where it is: don't redo what's done, and answer the user's new message below.",
    "<conversation>",
    body,
    "</conversation>",
    "The user's new message:",
    text,
  ].join("\n\n")
}
