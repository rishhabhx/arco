/**
 * arco agent: the arco agent's chat, arco's own or (--here, --project) a project's. in a terminal it opens in the
 * dashboard; `say` sends it a message and prints its answer once its turn is done.
 */
import path from "node:path"
import { ArcoClient } from "@arco/core/client"
import { ArcoError } from "@arco/core/protocol"
import type { SessionInfo } from "@arco/core/types"
import type { ChatItem } from "@arco/core/chat/types"
import { flagAgent, flagText, out } from "./shared.ts"
import type { CommandModule, OfflineCtx } from "./shared.ts"

/** arco agent [say <text> | stop | status] [--here | --project dir] [--new] [--agent a] [--account x] [--model m] [--effort e] */
async function agentCommand({ rest, flags, json }: OfflineCtx): Promise<number> {
  const projectFlag = flagText(flags, "project")
  const project = projectFlag ? path.resolve(projectFlag) : flags.here ? process.cwd() : null
  const c = await ArcoClient.connect({ client: "cli" })
  let s: SessionInfo
  try {
    if (rest[0] === "status" || rest[0] === "stop") {
      const cur: SessionInfo | null = await c.request("agent.get", { project })
      if (cur && rest[0] === "stop") await c.request("session.stop", { id: cur.id })
      out(json, { session: cur }, () =>
        !cur
          ? "No arco agent yet; arco agent starts one."
          : rest[0] === "stop"
            ? `Stopping the arco agent (${cur.id}); its next message starts it again where it was.`
            : `${cur.id}  ${cur.agent}${cur.accountId ? ` on ${cur.accountId}` : ""}${cur.meta.model ? ` · ${String(cur.meta.model)}` : ""}  ${cur.status}\n  open: arco agent${project ? " --here" : ""}`,
      )
      return 0
    }
    if (rest[0] === "say") {
      const text = rest.slice(1).join(" ").trim()
      if (!text)
        throw new ArcoError(
          "missing_argument",
          "Say what? arco agent say <message>",
          'arco agent say "what\'s going on?"',
        )
      return await say(c, project, text, json, flags)
    }
    if (rest[0])
      throw new ArcoError(
        "invalid_arguments",
        `Unknown arco agent command ${rest[0]}: say, stop or status.`,
        "arco agent",
      )
    s = await c.request("agent.start", {
      project,
      agent: flagAgent(flags, "agent", "a"),
      accountId: flagText(flags, "account"),
      model: flagText(flags, "model", "m"),
      effort: flagText(flags, "effort"),
      fresh: Boolean(flags.new),
    })
  } finally {
    c.close()
  }
  // in a script, or asked for the result: say which session it is instead of opening it.
  if (json || !process.stdout.isTTY || !process.stdin.isTTY) {
    out(
      json,
      { session: s },
      () =>
        `${s.id}  the arco agent (${s.agent}${s.accountId ? ` on ${s.accountId}` : ""})\n  open: arco agent${project ? " --here" : ""}\n  ask: arco agent say "…"`,
    )
    return 0
  }
  const { runTui } = await import("@arco/tui")
  await runTui({ cwd: process.cwd(), agent: { project } })
  return 0
}

/** sends a message to the arco agent's chat and prints what it answered, once its turn is done. */
async function say(
  c: ArcoClient,
  project: string | null,
  text: string,
  json: boolean,
  flags: OfflineCtx["flags"],
): Promise<number> {
  const cur: SessionInfo | null = await c.request("agent.get", { project })
  const before = cur ? (await c.request("chat.items", { id: cur.id })).items.length : 0
  const s: SessionInfo = await c.request("agent.start", {
    project,
    agent: flagAgent(flags, "agent", "a"),
    accountId: flagText(flags, "account"),
    model: flagText(flags, "model", "m"),
    effort: flagText(flags, "effort"),
    fresh: Boolean(flags.new),
    prompt: text,
  })
  const start = cur && cur.id === s.id ? before : 0
  const deadline = Date.now() + 60 * 60_000
  for (;;) {
    const { items } = await c.request("chat.items", { id: s.id })
    const mine = items.slice(start)
    const asked = mine.find((i) => i.kind === "approval" && i.status === "pending")
    if (asked && asked.kind === "approval")
      throw new ArcoError(
        "needs_you",
        `The arco agent asks to run ${asked.tool}: ${asked.detail}. Answer it in the dashboard.`,
        `arco agent${project ? " --here" : ""}`,
      )
    // the turn that answered this message: the first that ended after it.
    const userAt = mine.findIndex((i) => i.kind === "user" && i.text === text)
    const turn = userAt >= 0 ? mine.slice(userAt).find((i) => i.kind === "turn") : undefined
    if (turn && turn.kind === "turn") {
      const said = mine
        .slice(userAt)
        .filter((i): i is Extract<ChatItem, { kind: "assistant" }> => i.kind === "assistant")
        .map((i) => i.text.trim())
        .filter(Boolean)
      out(
        json,
        { session: s.id, end: turn.end, reply: said.join("\n\n"), items: mine.slice(userAt) },
        () => said.join("\n\n") || `(no answer; the turn ${turn.end})`,
      )
      return turn.end === "completed" ? 0 : 1
    }
    if (Date.now() > deadline) throw new ArcoError("timeout", "The arco agent didn't answer within an hour.")
    await Bun.sleep(400)
  }
}

export const commands: CommandModule["commands"] = {}
export const offline: CommandModule["offline"] = { agent: agentCommand }
