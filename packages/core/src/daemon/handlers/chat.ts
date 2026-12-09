/**
 * the daemon's requests about chats (daemon/chat.ts): a chat's items so far, a message, an answer to what its agent
 * asked, stopping its turn, and what its next turn runs on. clients follow a chat with the chat.item and chat.delta
 * events after reading its items. its agent reads what it wasn't given of the chat with chat.read (read_conversation).
 */
import path from "node:path"
import type { Daemon } from "../../daemon.ts"
import type { Handler } from "../shared.ts"
import type { AgentKind, SessionInfo } from "../../types.ts"
import type { ChatItem, ChatTarget } from "../../chat/types.ts"
import { chatOf } from "../chat.ts"
import { readConversation } from "../../chat/context.ts"
import { createSession } from "../processes.ts"

export interface ChatState {
  items: ChatItem[]
  target: ChatTarget
  /** a turn is under way (or waits on the user's answer). */
  running: boolean
}

export function chatHandlers(d: Daemon) {
  return {
    "chat.items": (_c, p: { id: string }): ChatState => {
      const chat = chatOf(d, d.rt(String(p?.id ?? "")))
      return { items: chat.items, target: chat.target, running: chat.running }
    },
    // the chat as its agent reads it (read_conversation): items by number, or those that mention something.
    "chat.read": (
      _c,
      p: { id: string; from?: number | null; to?: number | null; query?: string | null },
    ): { text: string } => ({ text: readConversation(chatOf(d, d.rt(String(p?.id ?? ""))).items, p ?? {}) }),
    "chat.send": (_c, p: { id: string; text: string }) => {
      chatOf(d, d.rt(String(p?.id ?? ""))).send(String(p?.text ?? ""))
      return { ok: true }
    },
    // what the next turn runs on: another agent, account, model or effort; the conversation goes with it.
    "chat.target": (
      _c,
      p: {
        id: string
        agent?: AgentKind | null
        accountId?: string | null
        model?: string | null
        effort?: string | null
      },
    ): ChatTarget => chatOf(d, d.rt(String(p?.id ?? ""))).retarget(p),
    "chat.answer": (_c, p: { id: string; item: string; allow: boolean; always?: boolean }) => {
      chatOf(d, d.rt(String(p?.id ?? ""))).answer(String(p?.item ?? ""), Boolean(p?.allow), Boolean(p?.always))
      return { ok: true }
    },
    "chat.interrupt": async (_c, p: { id: string }) => {
      await chatOf(d, d.rt(String(p?.id ?? ""))).interrupt()
      return { ok: true }
    },
    // a new chat in a folder, on the given agent, account and model (the default agent's, else).
    "chat.start": (
      _c,
      p: {
        cwd: string
        agent?: AgentKind
        accountId?: string | null
        model?: string
        effort?: string
        title?: string
        prompt?: string
      },
    ): Promise<SessionInfo> =>
      createSession(d, {
        agent: p?.agent,
        accountId: p?.accountId ?? undefined,
        model: p?.model,
        effort: p?.effort,
        title: p?.title,
        prompt: p?.prompt,
        cwd: path.resolve(String(p?.cwd ?? ".")),
        worktree: false,
        transport: "chat",
      }),
  } satisfies Record<string, Handler>
}
