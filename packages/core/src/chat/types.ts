/**
 * a chat as arco keeps it: what was said and done, item by item, whichever agent said it. the agents' own records
 * hold their side; this one holds the whole conversation across agents, accounts and models, so a chat can move to
 * another agent mid-conversation and still be one conversation.
 */
import type { AgentKind } from "../types.ts"

/** what a chat's next turn runs on. */
export interface ChatTarget {
  agent: AgentKind
  accountId: string | null
  model: string | null
  effort: string | null
}

interface Base {
  /** unique within the chat; an item said again with the same id replaces the one before. */
  id: string
  at: number
  /**
   * the agent's conversation whose turn made it (chat/context.ts conversationKey): what an agent coming back to its
   * own conversation is given leaves out what it said and did itself. on what an agent's turns make.
   */
  by?: string
  /** set aside by an edit from an earlier message: kept in the log, out of the conversation. */
  rewound?: boolean
  /** a queued message taken back before its turn: kept in the log, never sent. */
  withdrawn?: boolean
}

export type ChatItem =
  | (Base & {
      kind: "user"
      text: string
      /** waiting for the turn under way to end. */
      queued?: boolean
    })
  | (Base & {
      kind: "assistant"
      text: string
      /** still being written. */
      streaming: boolean
      agent: AgentKind
      model: string | null
    })
  | (Base & { kind: "thinking"; text: string; streaming: boolean })
  | (Base & {
      kind: "tool"
      /** the tool as the agent names it (Bash, Edit, shell, arco.start_session…). */
      name: string
      /** what it does, in a line: the command, the file, the session it starts. */
      title: string
      status: "running" | "done" | "failed"
      /** the end of what it returned. */
      output: string | null
    })
  | (Base & {
      kind: "approval"
      tool: string
      detail: string
      status: "pending" | "allowed" | "denied"
      /** the agent takes "allow from now on" for this. */
      canAlways: boolean
    })
  | (Base & {
      kind: "notice"
      /** switch: the chat moved to another agent, account or model. session: a session it started. */
      tone: "info" | "switch" | "error" | "session"
      text: string
      /** the session a "session" notice is about. */
      session?: string | null
    })
  | (Base & {
      kind: "turn"
      /** how the turn ended: completed, interrupted, failed. */
      end: string
      agent: AgentKind
      model: string | null
      accountId: string | null
      /** input counts all of it, cached too; cached: what was read from the provider's cache (billed at a fraction). */
      tokens: { input: number; output: number; cached?: number | null } | null
      costUSD: number | null
      durationMs: number
    })

/** what's sent to clients as a chat changes: an item added or replaced, or more text for one being written. */
export type ChatEvent = { id: string; item: ChatItem } | { id: string; delta: { item: string; text: string } }
