/** the daemon's requests for the arco agent: starting its chat, and what its tools read and start. */
import type { Daemon } from "../../daemon.ts"
import type { Handler } from "../shared.ts"
import type { AgentKind, CreateSessionParams } from "../../types.ts"
import { agentRuntime, sessionReport, startAgent, startForAgent, waitSessions } from "../orchestrator.ts"

export function agentHandlers(d: Daemon) {
  return {
    // the arco agent's session: a project's (its folder), or arco's own; null when there is none.
    "agent.get": (_c, p: { project?: string | null }) => {
      const rt = agentRuntime(d, p?.project ?? null)
      return rt ? d.view(rt) : null
    },
    // the arco agent's chat: the one there is, or a new one (fresh: a new conversation). a prompt is sent to it.
    "agent.start": (
      _c,
      p: {
        project?: string | null
        agent?: AgentKind
        accountId?: string | null
        model?: string
        effort?: string
        fresh?: boolean
        prompt?: string
      },
    ) => startAgent(d, p ?? {}),
    // a session the arco agent starts: it hears when that one finishes or needs the user.
    "agent.session": (_c, p: CreateSessionParams & { from: string | null }) => startForAgent(d, p),
    // one session as the arco agent reads it: state, last message, changes, the end of its screen.
    "session.report": async (_c, p: { id: string }) => sessionReport(d, d.rt(String(p.id ?? ""))),
    // until sessions finish their turn or need the user, or the timeout.
    "session.wait": (conn, p: { ids: string[]; any?: boolean; timeoutMs?: number }) => waitSessions(d, conn, p),
  } satisfies Record<string, Handler>
}
