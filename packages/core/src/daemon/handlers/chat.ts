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
import { ArcoError } from "../../protocol.ts"
import { chatOf } from "../chat.ts"
import { readConversation } from "../../chat/context.ts"
import { chatFile, writeChatItem } from "../../chat/log.ts"
import { createSession } from "../processes.ts"
import { startAgent } from "../orchestrator.ts"
import { mentionCandidates, type MentionCandidate } from "../mentions.ts"
import type { Runtime } from "../shared.ts"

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
    // steer: while a turn is under way, it ends now and this goes in at once; else this waits for it (queued).
    "chat.send": (_c, p: { id: string; text: string; steer?: boolean }) => {
      chatOf(d, d.rt(String(p?.id ?? ""))).send(String(p?.text ?? ""), { user: true }, { steer: Boolean(p?.steer) })
      return { ok: true }
    },
    // a queued message taken back before its turn (its text, to write again), or sent now.
    "chat.withdraw": (_c, p: { id: string; item: string }) => ({
      text: chatOf(d, d.rt(String(p?.id ?? ""))).withdraw(String(p?.item ?? "")),
    }),
    "chat.sendNow": (_c, p: { id: string; item: string }) => {
      chatOf(d, d.rt(String(p?.id ?? ""))).sendNow(String(p?.item ?? ""))
      return { ok: true }
    },
    // go on from an earlier message of the user's, said again: what came after it is set aside.
    "chat.rewind": (_c, p: { id: string; item: string; text: string }) => {
      chatOf(d, d.rt(String(p?.id ?? ""))).rewind(String(p?.item ?? ""), String(p?.text ?? ""))
      return { ok: true }
    },
    // a new chat that goes on from one of this one's replies: the conversation up to it, on the same agent and model.
    "chat.fork": (_c, p: { id: string; item: string }): Promise<SessionInfo> =>
      forkChat(d, d.rt(String(p?.id ?? "")), String(p?.item ?? "")),
    // what @ (files, sessions) or # (pull requests) can name in the chat, for what's been typed after it.
    "chat.mentions": (_c, p: { id: string; sigil: "@" | "#"; query?: string }): Promise<MentionCandidate[]> =>
      mentionCandidates(d, d.rt(String(p?.id ?? "")), p?.sigil === "#" ? "#" : "@", String(p?.query ?? "")),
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

/**
 * a chat that goes on from a reply of another's: the conversation up to it (and its user's messages before), on the
 * same agent, account, model and effort, in the same folder. its agent starts a new conversation given that. a fork
 * of an arco agent's chat is that arco agent's new conversation; the old one stays in arco's history.
 */
async function forkChat(d: Daemon, rt: Runtime, itemId: string): Promise<SessionInfo> {
  const chat = chatOf(d, rt)
  const at = chat.items.findIndex((x) => x.id === itemId)
  const it = chat.items[at]
  if (it?.kind !== "assistant" || it.rewound || it.withdrawn)
    throw new ArcoError("not_found", "Fork goes on from one of the agent's replies in the chat.")
  const t = chat.target
  const i = rt.info
  const s =
    i.meta.orchestrator === true
      ? await startAgent(d, {
          project: typeof i.meta.project === "string" ? i.meta.project : null,
          agent: t.agent,
          accountId: t.accountId,
          model: t.model ?? undefined,
          effort: t.effort ?? undefined,
          fresh: true,
        })
      : await createSession(d, {
          agent: t.agent,
          accountId: t.accountId ?? undefined,
          model: t.model ?? undefined,
          effort: t.effort ?? undefined,
          cwd: i.worktreePath,
          worktree: false,
          transport: "chat",
          title: `${i.title} (fork)`,
        })
  // its items: what was said up to the reply, as no agent of its own has seen it.
  const file = chatFile(s.id)
  for (const x of chat.items.slice(0, at + 1)) {
    if (x.rewound || x.withdrawn || (x.kind === "notice" && x.tone === "session")) continue
    const { by: _, ...rest } = x
    writeChatItem(file, rest as ChatItem)
  }
  writeChatItem(file, {
    kind: "notice",
    id: `nfork${Date.now().toString(36)}`,
    at: Date.now(),
    tone: "info",
    text: `forked from “${i.title}” at #${at + 1}: this conversation goes on from that reply`,
    session: null,
  })
  // made before its items were written (a client asked): read them again.
  const made = d.runtimes.get(s.id)
  if (made) {
    made.chat = null
    d.setMeta(made, { forkedFrom: { session: i.id, item: itemId } })
  }
  return s
}
