/** commands that hand work between agents and accounts: review, switch, handoff. */
import { ArcoError } from "@arco/core/protocol"
import type { SessionInfo } from "@arco/core/types"
import { flagText, flagAgentOrAuto, out, agentLabel } from "./shared.ts"
import type { Ctx, CommandModule } from "./shared.ts"

/** arco review */
async function reviewCommand({ c, rest, flags, json }: Ctx): Promise<number> {
  if (rest[0] === "apply") {
    if (!rest[1]) throw new ArcoError("missing_argument", "Which review session? Pass its id.", "arco ls")
    await c.request("review.apply", { id: rest[1] })
    out(json, { ok: true }, () => `Sent review ${rest[1]} to its author`)
    return 0
  }
  if (!rest[0]) throw new ArcoError("missing_argument", "Which session should be reviewed?", "arco ls")
  const s: SessionInfo = await c.request("session.review", {
    id: rest[0],
    agent: flagAgentOrAuto(flags, "agent"),
    accountId: flagText(flags, "account") ?? null,
    autoApply: Boolean(flags["auto-apply"]),
    model: flagText(flags, "model", "m"),
  })
  out(json, { session: s }, () => `${s.id}  ${s.agent} reviewing ${rest[0]}  (arco attach ${s.id})`)
  return 0
}

/** arco switch */
async function switchCommand({ c, rest, flags, json }: Ctx): Promise<number> {
  if (!rest[0]) throw new ArcoError("missing_argument", "Which session? Pass its id.", "arco ls")
  if (flags.account === undefined && flags.model === undefined && flags.m === undefined && flags.effort === undefined) {
    throw new ArcoError(
      "missing_argument",
      "Switch to what? Pass --account, --model and/or --effort.",
      `arco switch ${rest[0]} --account <id>`,
    )
  }
  const str = (v: unknown) => (v === undefined ? undefined : String(v))
  const s: SessionInfo = await c.request("session.switch", {
    id: rest[0],
    accountId: str(flags.account),
    model: str(flags.model ?? flags.m),
    effort: str(flags.effort),
    force: Boolean(flags.force),
  })
  const model = typeof s.meta.model === "string" ? s.meta.model : "its default model"
  out(
    json,
    { session: s },
    () =>
      `${s.id}  ${agentLabel(s)} on ${s.accountId ?? "its account"}, ${model}: the conversation goes on\n  attach: arco attach ${s.id}`,
  )
  return 0
}

/** arco handoff */
async function handoffCommand({ c, rest, flags, json }: Ctx): Promise<number> {
  if (!rest[0]) throw new ArcoError("missing_argument", "Which session? Pass its id.", "arco ls")
  const s: SessionInfo = await c.request("session.handoff", {
    id: rest[0],
    agent: flagAgentOrAuto(flags, "agent", "a"),
    accountId: flagText(flags, "account") ?? null,
    model: flagText(flags, "model", "m"),
    effort: flagText(flags, "effort"),
    transport: flags.acp ? "acp" : undefined,
    approve: flags.approve === "auto" ? "auto" : undefined,
    message: flagText(flags, "message"),
  })
  out(
    json,
    { session: s },
    () =>
      `${s.id}  ${s.agent}${s.accountId ? ` (${s.accountId})` : ""} continues ${rest[0]} in ${s.worktreePath}\n  attach: arco attach ${s.id}`,
  )
  return 0
}

export const commands: CommandModule["commands"] = {
  review: reviewCommand,
  switch: switchCommand,
  handoff: handoffCommand,
}
export const offline: CommandModule["offline"] = {}
