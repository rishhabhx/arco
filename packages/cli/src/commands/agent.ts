/** arco agent: the arco agent's chat, started or resumed, in this terminal. */
import { ArcoClient } from "@arco/core/client"
import { ArcoError } from "@arco/core/protocol"
import type { SessionInfo } from "@arco/core/types"
import { attach } from "../attach.ts"
import { flagAgent, flagText, out } from "./shared.ts"
import type { CommandModule, OfflineCtx } from "./shared.ts"

/** arco agent [stop | status] [--new] [--agent a] [--account x] [--model m] [--effort e] */
async function agentCommand({ rest, flags, json }: OfflineCtx): Promise<number> {
  const c = await ArcoClient.connect({ client: "cli" })
  let s: SessionInfo
  try {
    if (rest[0] === "status" || rest[0] === "stop") {
      const cur: SessionInfo | null = await c.request("agent.get")
      if (cur && rest[0] === "stop") await c.request("session.stop", { id: cur.id })
      out(json, { session: cur }, () =>
        !cur
          ? "No arco agent yet; arco agent starts one."
          : rest[0] === "stop"
            ? `Stopping the arco agent (${cur.id}); arco agent resumes its conversation.`
            : `${cur.id}  ${cur.agent}${cur.accountId ? ` on ${cur.accountId}` : ""}  ${cur.status}\n  attach: arco agent`,
      )
      return 0
    }
    if (rest[0])
      throw new ArcoError("invalid_arguments", `Unknown arco agent command ${rest[0]}: stop or status.`, "arco agent")
    s = await c.request("agent.start", {
      agent: flagAgent(flags, "agent", "a"),
      accountId: flagText(flags, "account"),
      model: flagText(flags, "model", "m"),
      effort: flagText(flags, "effort"),
      fresh: Boolean(flags.new),
      cols: process.stdout.columns || undefined,
      rows: process.stdout.rows || undefined,
    })
  } finally {
    c.close()
  }
  // in a script, or asked for the result: say which session it is instead of opening it.
  if (json || !process.stdout.isTTY || !process.stdin.isTTY) {
    out(
      json,
      { session: s },
      () => `${s.id}  the arco agent (${s.agent}${s.accountId ? ` on ${s.accountId}` : ""})\n  attach: arco agent`,
    )
    return 0
  }
  return attach(s.id)
}

export const commands: CommandModule["commands"] = {}
export const offline: CommandModule["offline"] = { agent: agentCommand }
