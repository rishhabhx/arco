/** commands for what sessions changed: diffs, turns, conflicts, merging, pull requests, clean-up. */
import { ArcoError } from "@arco/core/protocol"
import { formatStatus } from "@arco/core/coordination/prstatus"
import type { SessionInfo } from "@arco/core/types"
import { flagText, out, prState, ago, boxTable } from "./shared.ts"
import type { Ctx, CommandModule } from "./shared.ts"

/** arco clean */
async function cleanCommand({ c, flags, json }: Ctx): Promise<number> {
  const r = await c.request("clean", {
    dryRun: Boolean(flags["dry-run"]),
    repoPath: flags.here ? process.cwd() : undefined,
  })
  const size = (b: number | null) =>
    b === null
      ? "?"
      : b >= 1e9
        ? `${(b / 1e9).toFixed(1)} GB`
        : b >= 1e6
          ? `${Math.round(b / 1e6)} MB`
          : `${Math.round(b / 1e3)} KB`
  out(json, r, () => {
    const lines: string[] = []
    if (r.go.length) {
      lines.push(
        `${r.dryRun ? "Would remove" : "Removed"} ${r.go.length} finished ${r.go.length === 1 ? "worktree" : "worktrees"} (${size(r.bytes)}):`,
      )
      lines.push(
        boxTable(
          r.go.map((g: any) => [g.id, g.title, g.why, size(g.bytes), g.deleteBranch ? "branch too" : "branch kept"]),
          ["ID", "TASK", "WHY", "SIZE", "BRANCH"],
        ),
      )
    } else lines.push("Nothing finished to clean up.")
    if (r.keep.length) {
      lines.push(`Kept ${r.keep.length}, with work not committed:`)
      lines.push(
        boxTable(
          r.keep.map((k: any) => [k.id, k.title, k.why]),
          ["ID", "TASK", "WHY"],
        ),
      )
    }
    if (r.dryRun && r.go.length) lines.push("Remove them: arco clean")
    return lines.join("\n")
  })
  return 0
}

/** arco turns */
async function turnsCommand({ c, rest, flags, json }: Ctx): Promise<number> {
  const id = rest[0]
  if (!id) throw new ArcoError("missing_argument", "Which session? Pass its id.", "arco ls")
  if (rest[1] !== undefined) {
    const d = await c.request("session.turnDiff", { id, n: Number(rest[1]), file: flagText(flags, "file") })
    if (json) out(true, d, () => "")
    else if (flags.stat)
      out(
        false,
        d,
        () =>
          d.files.map((f: any) => `${f.status} ${f.path}  +${f.additions ?? "?"} -${f.deletions ?? "?"}`).join("\n") ||
          "No changes",
      )
    else process.stdout.write(d.patch || "No changes\n")
    return 0
  }
  const turns: any[] = await c.request("session.turns", { id })
  out(json, { turns }, () =>
    turns.length
      ? boxTable(
          turns.map((t) => [
            String(t.n),
            ago(t.at),
            t.files === null ? "" : `${t.files} ${t.files === 1 ? "file" : "files"}`,
            t.files === null ? "" : `+${t.plus} -${t.minus}`,
            t.note ?? "",
          ]),
          ["TURN", "AGO", "CHANGED", "LINES", "NOTE"],
        ) + `\nOne turn's diff: arco turns ${id} <n>   back to after a turn: arco rewind ${id} <n>`
      : `${id} has no checkpoints yet: one is taken when its agent starts and after each turn.`,
  )
  return 0
}

/** arco rewind */
async function rewindCommand({ c, rest, flags, json }: Ctx): Promise<number> {
  const [id, n] = rest
  if (!id || n === undefined || !/^\d+$/.test(n))
    throw new ArcoError("missing_argument", "Usage: arco rewind <id> <turn>", id ? `arco turns ${id}` : "arco ls")
  const r = await c.request("session.rewind", { id, n: Number(n), tell: !flags.quiet })
  out(json, r, () =>
    [
      `${id}'s files are back as they were after turn ${r.to}: ${r.restored.length} restored, ${r.deleted.length} removed.`,
      r.told ? "Its agent was told." : "",
      r.saved !== null ? `Undo: arco rewind ${id} ${r.saved}` : "",
    ]
      .filter(Boolean)
      .join("\n"),
  )
  return 0
}

/** arco diff */
async function diffCommand({ c, rest, flags, json }: Ctx): Promise<number> {
  if (!rest[0]) throw new ArcoError("missing_argument", "Which session? Pass its id.", "arco ls")
  const d = await c.request("session.diff", { id: rest[0], file: flagText(flags, "file") })
  if (json) out(true, d, () => "")
  else if (flags.stat)
    out(
      false,
      d,
      () =>
        d.files.map((f: any) => `${f.status} ${f.path}  +${f.additions ?? "?"} -${f.deletions ?? "?"}`).join("\n") ||
        "No changes",
    )
  else process.stdout.write(d.patch ? d.patch + "\n" : "No changes\n")
  return 0
}

/** arco conflicts */
async function conflictsCommand({ c, flags, json }: Ctx): Promise<number> {
  const reports = await c.request("conflicts.scan", { repoPath: flagText(flags, "repo") })
  out(json, { reports }, () => {
    const lines: string[] = []
    for (const r of reports) {
      lines.push(`${r.repoPath}`)
      if (!r.overlaps.length && !r.conflicts.length && !r.baseConflicts.length && !r.shared?.length)
        lines.push("  no overlapping changes")
      for (const sh of r.shared ?? [])
        lines.push(`  ⚠ ${sh.sessions.join(", ")} are all editing ${sh.path} directly (same checkout, no isolation)`)
      for (const o of r.overlaps) lines.push(`  ! ${o.path}  changed by ${o.sessions.join(", ")}`)
      for (const x of r.conflicts) lines.push(`  ✗ ${x.a} × ${x.b} will conflict in ${x.files.join(", ")}`)
      for (const b of r.baseConflicts)
        lines.push(`  ✗ ${b.session} conflicts with ${b.baseRef} in ${b.files.join(", ")}`)
      for (const e of r.errors) lines.push(`  ? ${e.session}: ${e.message}`)
    }
    return lines.join("\n") || "No sessions in git repositories."
  })
  return 0
}

/** arco merge */
async function mergeCommand({ c, rest, flags, json }: Ctx): Promise<number> {
  if (!rest.length) throw new ArcoError("missing_argument", "Which session? Pass its id.", "arco ls")
  const strategy = flags.squash ? "squash" : flags.ff ? "ff" : "merge"
  const results: any[] = []
  for (const id of rest) {
    const r = await c.request("session.merge", {
      id,
      into: flagText(flags, "into"),
      strategy,
      message: flagText(flags, "message"),
      force: Boolean(flags.force),
    })
    results.push({ id, ...r })
    if (r.status === "conflict") break
  }
  const conflict = results.find((r) => r.status === "conflict")
  const done = results.filter((r) => r.status !== "conflict")
  const line = (id: string, r: any) =>
    r.status === "merged"
      ? `${id} merged into ${r.target} (${r.fastForward ? "fast-forward" : String(r.commit).slice(0, 10)})`
      : `${id} is already in ${r.target}`
  if (done.length || !conflict) {
    out(json, { results: done }, () =>
      done
        .flatMap((r) => (r.repos?.length ? r.repos.map((x: any) => line(`${r.id} ${x.repo}`, x)) : [line(r.id, r)]))
        .join("\n"),
    )
  }
  if (conflict)
    throw new ArcoError(
      "merge_conflict",
      `${conflict.id} conflicts with ${conflict.target} in ${conflict.files.join(", ")}; nothing was changed.`,
      `arco sync ${conflict.id}`,
    )
  return 0
}

/** arco stack */
async function stackCommand({ c, rest, flags, json }: Ctx): Promise<number> {
  if (!rest.length) throw new ArcoError("missing_argument", "Which sessions? Pass their ids.", "arco ls")
  const r = await c.request("session.stack", {
    ids: rest,
    into: flagText(flags, "into"),
    base: flagText(flags, "base"),
    dryRun: Boolean(flags["dry-run"]),
    force: Boolean(flags.force),
  })
  out(json, r, () => {
    const lines: string[] = []
    // with a task across several repositories, an integration branch in each repository they changed.
    const repos: { repo: string; created: string | null }[] | undefined = "repos" in r ? r.repos : undefined
    if (repos)
      lines.push(
        ...repos
          .filter((x) => x.created)
          .map((x) => `${r.dryRun ? "Would create" : "Created"} ${r.target} in ${x.repo} at ${x.created}`),
      )
    else if (r.created) lines.push(`${r.dryRun ? "Would create" : "Created"} ${r.target} at ${r.created}`)
    if (r.dryRun) lines.push(...r.order.map((id: string, n: number) => `${n + 1}. ${id} merges cleanly`))
    else
      lines.push(
        ...r.merged.map((m: any) => {
          const where = m.repo ? ` in ${m.repo}` : ""
          return m.status === "merged"
            ? `${m.id} merged into ${m.target}${where} (${m.fastForward ? "fast-forward" : m.commit.slice(0, 10)})`
            : `${m.id} is already in ${m.target}${where}`
        }),
      )
    lines.push(...r.conflicts.map((x: any) => `${x.id} conflicts in ${x.files.join(", ")}`))
    return lines.join("\n") || "Nothing to stack"
  })
  const first = r.conflicts[0]
  if (first && !r.dryRun) {
    throw new ArcoError(
      "merge_conflict",
      `${r.conflicts.map((x: any) => x.id).join(", ")} conflict${r.conflicts.length > 1 ? "" : "s"} with ${r.target}; the rest is stacked.`,
      `arco sync ${first.id} --from ${r.target}`,
    )
  }
  return 0
}

/** arco sync */
async function syncCommand({ c, rest, flags, json }: Ctx): Promise<number> {
  if (!rest[0]) throw new ArcoError("missing_argument", "Which session? Pass its id.", "arco ls")
  const r = await c.request("session.sync", {
    id: rest[0],
    from: flagText(flags, "from"),
    send: flags.send !== false,
    force: Boolean(flags.force),
  })
  out(json, r, () =>
    r.status === "conflict"
      ? `Conflicts in ${r.files.join(", ")}; ${r.sentToAgent ? "sent to the agent to resolve" : `resolve them in the session: arco attach ${rest[0]}`}`
      : r.status === "merged"
        ? `Brought the base into ${rest[0]}${
            "repos" in r
              ? ` (${r.repos
                  .filter((x) => x.status === "merged")
                  .map((x) => x.repo)
                  .join(", ")})`
              : ` (${String(r.commit).slice(0, 10)})`
          }`
        : `${rest[0]} is up to date`,
  )
  return 0
}

/** arco pr status|logs|rerun|update|merge <id>: a session's pull request on GitHub. */
async function prActionCommand(sub: string, { c, rest, flags, json }: Ctx): Promise<number> {
  const id = rest[0]
  if (!id) throw new ArcoError("missing_argument", "Which session? Pass its id.", "arco ls")
  const base = { id, repo: flagText(flags, "repo") ?? null }
  switch (sub) {
    case "status": {
      const s = await c.request("pr.status", base)
      out(json, s, () => formatStatus(s))
      return 0
    }
    case "logs": {
      const r = await c.request("pr.logs", { ...base, check: flagText(flags, "job") ?? null })
      out(json, r, () =>
        [
          formatStatus(r.status),
          ...(r.logs.length
            ? r.logs.map((l) => `\n## ${l.check}${l.url ? ` (${l.url})` : ""}\n${l.log ?? `(${l.note ?? "no log"})`}`)
            : ["", "No failed checks."]),
        ].join("\n"),
      )
      return 0
    }
    case "rerun": {
      const r = await c.request("pr.rerun", base)
      out(json, r, () => `Running the failed jobs of run ${r.runs.join(", ")} again on #${r.status.number}.`)
      return 0
    }
    case "update": {
      const r = await c.request("pr.update", { ...base, rebase: Boolean(flags.rebase) })
      out(json, r, () => `Brought ${r.status.base} into #${r.status.number} (${r.how}).`)
      return 0
    }
    case "merge": {
      // from the command line, the person running it has looked: arco looks again and merges that head.
      await c.request("pr.status", base)
      const r = await c.request("pr.merge", {
        ...base,
        method: flagText(flags, "method") ?? null,
        auto: Boolean(flags.auto),
      })
      out(json, r, () =>
        r.auto && r.status.state !== "MERGED"
          ? `#${r.status.number} merges (${r.method}) once its required checks pass.`
          : `Merged #${r.status.number} into ${r.status.base} (${r.method}).`,
      )
      return 0
    }
  }
  return 0
}

const PR_ACTIONS = ["status", "logs", "rerun", "update", "merge"]

/** arco pr */
async function prCommand(ctx: Ctx): Promise<number> {
  const { c, rest, flags, json } = ctx
  if (rest[0] && PR_ACTIONS.includes(rest[0])) return prActionCommand(rest[0], { ...ctx, rest: rest.slice(1) })
  if (flags.watch || flags.unwatch) {
    if (!rest[0]) throw new ArcoError("missing_argument", "Which session? Pass its id.", "arco ls")
    const s: SessionInfo = await c.request("session.watchPr", { id: rest[0], on: !flags.unwatch })
    type W = { snapshot: { number: number; url: string; state: string; checks: Record<string, string> } | null }
    // a task across several repositories: its pull request in each one, by the repository's folder.
    const prs = s.meta.prs as Record<string, W> | null | undefined
    if (s.meta.workspace) {
      const seen = Object.entries(prs ?? {}).filter(([, x]) => x.snapshot)
      out(json, { session: s.id, prs: prs ?? null }, () =>
        flags.unwatch || !seen.length
          ? `${s.id}: not watching its pull requests.`
          : [
              ...seen.map(
                ([repo, x]) => `Watching ${repo} #${x.snapshot!.number} (${x.snapshot!.url}): ${prState(x.snapshot!)}.`,
              ),
              `A failed check, a conflict or a reviewer's comment on any of them wakes ${s.agent}.`,
            ].join("\n"),
      )
      return 0
    }
    const w = s.meta.pr as W | null
    out(json, { session: s.id, pr: w ?? null }, () =>
      flags.unwatch || !w?.snapshot
        ? `${s.id}: not watching its pull request.`
        : `Watching #${w.snapshot.number} (${w.snapshot.url}): ${prState(w.snapshot)}. A failed check, a conflict or a reviewer's comment wakes ${s.agent}.`,
    )
    return 0
  }
  if (!rest[0]) throw new ArcoError("missing_argument", "Which session? Pass its id.", "arco ls")
  const r = await c.request("session.pr", {
    id: rest[0],
    base: flagText(flags, "base"),
    title: flagText(flags, "title"),
    draft: Boolean(flags.draft),
    dryRun: Boolean(flags["dry-run"]),
  })
  const said = (x: any) =>
    "skipped" in x
      ? `nothing to send: ${x.skipped}`
      : x.via === "dry-run"
        ? x.commands.map((c: string[]) => c.join(" ")).join("\n")
        : (x.url ?? `Pushed ${x.branch} to ${x.remote}; open a pull request into ${x.base} from there.`)
  // a task across several repositories: a pull request in each one it changed.
  out(json, r, () => ("repos" in r ? r.repos.map((x) => `${x.repo}: ${said(x)}`).join("\n") : said(r)))
  return 0
}

export const commands: CommandModule["commands"] = {
  clean: cleanCommand,
  turns: turnsCommand,
  rewind: rewindCommand,
  diff: diffCommand,
  conflicts: conflictsCommand,
  merge: mergeCommand,
  stack: stackCommand,
  sync: syncCommand,
  pr: prCommand,
}
export const offline: CommandModule["offline"] = {}
