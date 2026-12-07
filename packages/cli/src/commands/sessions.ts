/** commands for sessions: listing, starting, typing into, stopping and finishing them. */
import { ArcoError } from "@arco/core/protocol"
import { openInTerminal } from "@arco/core/platform/launcher"
import { type SessionInfo, AGENT_KINDS, type AgentKind } from "@arco/core/types"
import { isTaskType, loadSettings, TASK_TYPES } from "@arco/core/accounts/profiles"
import { resetFromText } from "@arco/core/accounts/limits"
import { attach } from "../attach.ts"
import { flagText, out, clockAt, untilAt, decodeKeys, sessionRow, table, boxTable } from "./shared.ts"
import type { Ctx, OfflineCtx, CommandModule } from "./shared.ts"

/** arco attach */
async function attachCommand({ rest, flags }: OfflineCtx): Promise<number> {
  if (!rest[0]) throw new ArcoError("missing_argument", "Which session? Pass its id.", "arco ls")
  return attach(rest[0], { view: Boolean(flags.view) })
}

/** arco ls, arco list */
async function lsCommand({ c, flags, json }: Ctx): Promise<number> {
  const sessions: SessionInfo[] = await c.request("session.list", { external: flags.external !== false })
  out(json, { sessions }, () =>
    sessions.length
      ? table(sessions.map(sessionRow), [
          "ID",
          "STATUS",
          "AGENT",
          "WHERE",
          "REPO",
          "BRANCH",
          "CHANGES",
          "VIEWS",
          "ACTIVE",
          "TITLE",
        ])
      : 'No sessions yet. Start one: arco new "fix the flaky test"',
  )
  return 0
}

/** arco new */
async function newCommand({ c, rest, flags, json }: Ctx): Promise<number> {
  // in a folder of several repositories: the ones the task works across (law,law_backend, or all).
  const repos = flagText(flags, "repos")
    ?.split(",")
    .map((x) => x.trim())
    .filter(Boolean)
  const taskType = flags.type === undefined ? loadSettings().defaultType : String(flags.type)
  if (!isTaskType(taskType))
    throw new ArcoError(
      "invalid_arguments",
      `Unknown task type ${taskType}. Use one of: ${TASK_TYPES.map((t) => t.id).join(", ")}.`,
    )
  // --agents claude,codex:gpt-6-luna: the same task, each agent in its own worktree.
  if (typeof flags.agents === "string") {
    const picks = flags.agents
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean)
      .map((x) => {
        const [a, ...m] = x.split(":")
        if (!AGENT_KINDS.includes(a as AgentKind) || a === "shell")
          throw new ArcoError(
            "invalid_arguments",
            `Unknown agent ${a}. Use agents from: ${AGENT_KINDS.filter((k) => k !== "shell").join(", ")}.`,
          )
        return { agent: a as AgentKind, model: m.join(":") || undefined }
      })
    if (picks.length < 2)
      throw new ArcoError(
        "invalid_arguments",
        "--agents takes two or more, comma-separated: claude,codex (or claude:opus,claude:haiku).",
      )
    const prompt = rest.join(" ").trim()
    if (!prompt)
      throw new ArcoError(
        "missing_argument",
        "What's the task? Give it after the options.",
        'arco new --agents claude,codex "fix the login test"',
      )
    const base = String(flags.title ?? flags.t ?? prompt.split("\n")[0]!.slice(0, 60))
    const sessions: SessionInfo[] = []
    for (const pk of picks) {
      sessions.push(
        await c.request("session.create", {
          agent: pk.agent,
          model: pk.model,
          taskType,
          prompt,
          title: `${base} (${pk.agent}${pk.model ? ` ${pk.model}` : ""})`,
          cwd: process.cwd(),
          worktree: true,
          repos,
          baseRef: flagText(flags, "base"),
          cols: process.stdout.columns,
          rows: process.stdout.rows,
        }),
      )
    }
    out(
      json,
      { sessions },
      () =>
        `${boxTable(
          sessions.map((s) => [s.id, s.agent, String(s.meta.model ?? "default"), s.branch ?? s.worktreePath]),
          ["ID", "AGENT", "MODEL", "BRANCH"],
        )}\nCompare: arco diff <id>   review: arco review <id>   land one: arco merge <id>`,
    )
    return 0
  }
  const agentFlag = flags.agent ?? flags.a
  const agent = agentFlag === undefined ? undefined : (String(agentFlag) as AgentKind)
  if (agent !== undefined && !AGENT_KINDS.includes(agent))
    throw new ArcoError("invalid_arguments", `Unknown agent ${agent}. Use one of: ${AGENT_KINDS.join(", ")}.`)
  const prompt = rest.join(" ").trim() || undefined
  const s: SessionInfo = await c.request("session.create", {
    agent,
    taskType,
    effort: flagText(flags, "effort"),
    prompt,
    title: flagText(flags, "title", "t"),
    accountId: flagText(flags, "account"),
    cwd: process.cwd(),
    worktree: flags.worktree === undefined ? undefined : Boolean(flags.worktree),
    repos,
    baseRef: flagText(flags, "base"),
    model: flagText(flags, "model", "m"),
    transport: flags.acp ? "acp" : undefined,
    approve: flags.approve === "auto" ? "auto" : undefined,
    cols: process.stdout.columns,
    rows: process.stdout.rows,
  })
  if (flags.review) await c.request("session.update", { id: s.id, meta: { autoReview: true, autoApply: true } })
  if (flags.open) openInTerminal(s.id, s.title, s.worktreePath)
  const how = [s.meta.model, s.meta.effort && `effort ${s.meta.effort}`].filter(Boolean).join(", ")
  const across = s.meta.workspace as { repos: { name: string; baseRef: string | null }[] } | undefined
  out(
    json,
    { session: s },
    () =>
      `${s.id}  ${s.agent}${how ? ` (${how})` : ""} in ${s.worktreePath}${s.branch ? ` (${s.branch})` : ""}${across ? `\n  worktrees of ${across.repos.map((x) => `${x.name} (from ${x.baseRef})`).join(", ")}` : ""}\n  attach: arco attach ${s.id}    new terminal: arco open ${s.id}`,
  )
  return 0
}

/** arco adopt */
async function adoptCommand({ c, rest, flags, json }: Ctx): Promise<number> {
  if (!rest[0]) throw new ArcoError("missing_argument", "Which session? Pass its id.", "arco ls")
  const s: SessionInfo = await c.request("session.adopt", {
    id: rest[0],
    force: Boolean(flags.force),
    cols: process.stdout.columns,
    rows: process.stdout.rows,
  })
  if (process.stdout.isTTY && !json && !flags.detach) return attach(s.id)
  out(json, { session: s }, () => `Adopted as ${s.id}: arco attach ${s.id}`)
  return 0
}

/** arco open */
async function openCommand({ c, rest, json }: Ctx): Promise<number> {
  if (!rest[0]) throw new ArcoError("missing_argument", "Which session? Pass its id.", "arco ls")
  let s: SessionInfo = await c.request("session.get", { id: rest[0] })
  if (!["starting", "working", "waiting"].includes(s.status)) s = await c.request("session.resume", { id: s.id })
  const r = openInTerminal(s.id, s.title, s.worktreePath)
  out(
    json,
    { session: s, terminal: r.terminal },
    () =>
      `Opened ${s.id} in ${r.terminal}${s.attached ? ` (also attached in ${s.attached} other view${s.attached > 1 ? "s" : ""})` : ""}`,
  )
  return 0
}

/** arco send */
async function sendCommand({ c, rest, flags, json }: Ctx): Promise<number> {
  const [id, ...words] = rest
  if (!id || !words.length) throw new ArcoError("missing_argument", "Usage: arco send <id> <text>")
  await c.request(
    "session.send",
    flags.keys
      ? { id, raw: decodeKeys(words.join(" ")) }
      : { id, text: words.join(" "), submit: flags.submit !== false },
  )
  out(json, { ok: true }, () => `Sent to ${id}`)
  return 0
}

/** arco stop */
async function stopCommand({ c, rest, flags, json }: Ctx): Promise<number> {
  if (!rest[0]) throw new ArcoError("missing_argument", "Which session? Pass its id.", "arco ls")
  const r = await c.request("session.stop", { id: rest[0], force: Boolean(flags.force) })
  out(json, r, () => `Stopping ${rest[0]}`)
  return 0
}

/** arco resume */
async function resumeCommand({ c, rest, flags, json }: Ctx): Promise<number> {
  const id = rest[0]
  if (!id) throw new ArcoError("missing_argument", "Which session? Pass its id.", "arco ls")
  if (flags["at-reset"] && flags.cancel)
    throw new ArcoError("invalid_arguments", "Pass --at-reset or --cancel, not both.")
  if (flags["at-reset"] || flags.cancel) {
    const s: SessionInfo = await c.request("session.resumeAtReset", { id, on: !flags.cancel })
    const r = s.meta.limitReset as { at: number; source: string } | null
    out(json, { session: s }, () =>
      flags.cancel || !r
        ? `${s.id} won't be asked to go on when its limit resets. Later: arco resume ${s.id}`
        : `${s.id} goes on at ${clockAt(r.at + 60_000)} (in ${untilAt(r.at + 60_000)}), a minute after its usage limit resets${r.source === "message" ? ", as its limit message said" : ""}.`,
    )
    return 0
  }
  const before = Date.now()
  const s: SessionInfo = await c.request("session.resume", { id })
  const asked = Number(s.meta.limitResumedAt ?? 0) >= before
  out(json, { session: s }, () =>
    asked ? `Asked ${s.id} to go on past its usage limit: arco attach ${s.id}` : `Resumed ${s.id}: arco attach ${s.id}`,
  )
  return 0
}

/** arco rm, arco remove */
async function rmCommand({ c, rest, flags, json }: Ctx): Promise<number> {
  if (!rest[0]) throw new ArcoError("missing_argument", "Which session? Pass its id.", "arco ls")
  const r = await c.request("session.remove", {
    id: rest[0],
    worktree: !flags["keep-worktree"],
    deleteBranch: Boolean(flags["delete-branch"]),
  })
  out(json, { removed: r.id, external: r.external }, () =>
    r.external
      ? `${r.id} is off the list. arco didn't start it, so its conversation stays where its agent keeps it; it's listed again if it goes on.`
      : `Removed ${r.id}`,
  )
  return 0
}

/** arco snooze */
async function snoozeCommand({ c, rest, flags, json }: Ctx): Promise<number> {
  const id = rest[0]
  if (!id) throw new ArcoError("missing_argument", "Which session? Pass its id.", "arco ls")
  let until: number | null = Date.now() + 3_600_000
  if (flags.off) until = null
  else if (typeof flags.for === "string") {
    const m = /^(\d+(?:\.\d+)?)\s*(m|min|mins|minutes?|h|hours?|d|days?)$/i.exec(flags.for.trim())
    if (!m) throw new ArcoError("invalid_arguments", "--for is how long: 30m, 2h or 1d.")
    until = Date.now() + Number(m[1]) * (/^d/i.test(m[2]!) ? 86_400_000 : /^h/i.test(m[2]!) ? 3_600_000 : 60_000)
  } else if (typeof flags.until === "string") {
    const r = resetFromText(`resets ${flags.until.trim()}`)
    if (!r) throw new ArcoError("invalid_arguments", "--until is a time to come: 5pm, 17:30, Mon 9am or Dec 9, 9am.")
    until = r.at
  }
  const s: SessionInfo = await c.request("session.snooze", { id, until })
  out(json, { session: s }, () =>
    until ? `${s.id} is snoozed until ${clockAt(until)}; it wakes early if it needs you.` : `${s.id} is back.`,
  )
  return 0
}

/** arco done */
async function doneCommand({ c, rest, flags, json }: Ctx): Promise<number> {
  const id = rest[0] ?? process.env.ARCO_SESSION_ID
  if (!id)
    throw new ArcoError(
      "missing_argument",
      "Which session? Pass its id (or run this from inside an arco session).",
      "arco ls",
    )
  const s = await c.request("session.done", { id, summary: flagText(flags, "summary"), done: !flags.undo })
  out(json, { session: s }, () => `${s.id} marked ${s.done ? "done" : "not done"}`)
  return 0
}

/** arco queue */
async function queueCommand({ c, rest, flags, json }: Ctx): Promise<number> {
  const [id, ...words] = rest
  if (!id) throw new ArcoError("missing_argument", "Which session? Pass its id.", "arco ls")
  const remove = flags.rm === undefined ? undefined : Number(flags.rm)
  if (remove !== undefined && !Number.isInteger(remove))
    throw new ArcoError("invalid_arguments", "--rm takes the message's number in the queue: 1, 2…")
  const r = await c.request("session.queue", {
    id,
    text: words.join(" ") || undefined,
    remove,
    clear: Boolean(flags.clear),
  })
  out(json, r, () =>
    [
      r.sent ? `Sent to ${id} at once: it was waiting.` : "",
      r.queue.length
        ? r.queue.map((t: string, k: number) => `${k + 1}. ${t}`).join("\n")
        : r.sent
          ? ""
          : `${id}'s queue is empty.`,
    ]
      .filter(Boolean)
      .join("\n"),
  )
  return 0
}

export const commands: CommandModule["commands"] = {
  ls: lsCommand,
  list: lsCommand,
  "new": newCommand,
  adopt: adoptCommand,
  open: openCommand,
  send: sendCommand,
  stop: stopCommand,
  resume: resumeCommand,
  rm: rmCommand,
  remove: rmCommand,
  snooze: snoozeCommand,
  done: doneCommand,
  queue: queueCommand,
}
export const offline: CommandModule["offline"] = { attach: attachCommand }
