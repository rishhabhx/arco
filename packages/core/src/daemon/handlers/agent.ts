/** the daemon's requests for the arco agent: starting its chat, and what its tools read and start. */
import type { Daemon } from "../../daemon.ts"
import type { Handler } from "../shared.ts"
import type { AgentKind, CreateSessionParams } from "../../types.ts"
import { agentRuntime, sessionReport, startAgent, startForAgent, waitSessions } from "../orchestrator.ts"

export function agentHandlers(d: Daemon) {
  return {
    // the arco agent's session, or null when there is none.
    "agent.get": () => {
      const rt = agentRuntime(d)
      return rt ? d.view(rt) : null
    },
    // the arco agent, running: resumed, or started (fresh: a new conversation).
    "agent.start": (
      _c,
      p: {
        agent?: AgentKind
        accountId?: string | null
        model?: string
        effort?: string
        fresh?: boolean
        cols?: number
        rows?: number
      },
    ) => startAgent(d, p ?? {}),
    // a session the arco agent starts: it hears when that one finishes or needs the user.
    "agent.session": (_c, p: CreateSessionParams & { from: string }) => startForAgent(d, p),
    // one session as the arco agent reads it: state, last message, changes, the end of its screen.
    "session.report": async (_c, p: { id: string }) => sessionReport(d, d.rt(String(p.id ?? ""))),
    // until sessions finish their turn or need the user, or the timeout.
    "session.wait": (conn, p: { ids: string[]; any?: boolean; timeoutMs?: number }) => waitSessions(d, conn, p),
  } satisfies Record<string, Handler>
}
