/**
 * the tools a chat's agent gets besides its others: reading the chat as arco keeps it, across every agent and account
 * it ran on, for what it wasn't given when the chat came to it (said by number in a note), or what mentions something.
 */
import type { Requester } from "../mcp.ts"

export const CHAT_INSTRUCTIONS = `This conversation runs in arco's chat, which can move between agents, accounts and models. When it came to you, you were given what you hadn't seen of it; a note says by number what was left out to save room. read_conversation reads those messages, or finds the ones that mention something, when you need them.`

/** a chat whose agent has none of the sub-agent tools (sub-agents are off): moving the chat, and reading it. */
export const CHAT_ONLY_INSTRUCTIONS = `${CHAT_INSTRUCTIONS}

When the user asks you to switch, move or hand this conversation to another agent, account or model ("switch to codex", "go on with my work account", "use opus"), call move_conversation: arco does it as soon as your turn ends.`

export const CHAT_TOOLS = [
  {
    name: "read_conversation",
    description:
      "Read this chat as arco kept it, across every agent and account it ran on: the messages left out when it came to you (the note gives their numbers), or the ones that mention something. Numbers count the chat's items from 1. Read-only.",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "number", description: "First message to read (default 1)." },
        to: { type: "number", description: "Last message to read (default: the latest)." },
        query: { type: "string", description: "Only the messages that contain this (case doesn't matter)." },
      },
    },
  },
]

const num = (v: unknown) =>
  typeof v === "number" && Number.isFinite(v)
    ? v
    : typeof v === "string" && v.trim() && Number.isFinite(Number(v))
      ? Number(v)
      : null

/** a chat tool's answer, or null when `name` isn't one. */
export async function callChatTool(
  request: Requester,
  sessionId: string,
  name: string,
  args: any,
): Promise<string | null> {
  if (name !== "read_conversation") return null
  const a = args && typeof args === "object" ? args : {}
  const r = await request("chat.read", {
    id: sessionId,
    from: num(a.from),
    to: num(a.to),
    query: typeof a.query === "string" ? a.query : null,
  })
  return r.text
}
