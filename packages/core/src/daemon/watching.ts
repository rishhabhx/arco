/** agents seen on disk, including ones arco didn't start: their records read into sessions. */
import path from "node:path"
import { existsSync } from "node:fs"
import type { Daemon } from "../daemon.ts"
import { type Runtime, externalId, usageChanged, log } from "./shared.ts"
import { ArcoError } from "../protocol.ts"
import { adapterFor } from "../agents/adapters.ts"
import { watchRoots } from "../accounts/accounts.ts"
import * as G from "../git/git.ts"
import type { Observed } from "../records/watch.ts"
import { samePath } from "../coordination/projects.ts"
import type { SessionInfo, UsageInfo } from "../types.ts"
import { onLimit } from "./limits.ts"
import { afterTurn, failTurn, refreshAntigravityLimits } from "./hooks.ts"
import { scheduleConflictScan } from "./conflicts.ts"

export async function watchTick(d: Daemon) {
  if (d.watching || !d.watcher || d.stopping) return
  d.watching = true
  try {
    const byNative = new Map<string, Runtime>()
    for (const rt of d.runtimes.values())
      if (rt.info.agentSessionId) byNative.set(`${rt.info.agent}:${rt.info.agentSessionId}`, rt)
    // a conversation switched to another account has a record under both; the one it lives on now
    // (else the latest) is the conversation, the other a copy left behind.
    const latest = new Map<string, Observed>()
    for (const o of await d.watcher.scan(watchRoots(d.store))) {
      const prev = latest.get(o.key)
      const owner = byNative.get(o.key)?.info.accountId
      const better =
        !prev ||
        (owner
          ? (o.accountId === owner) > (prev.accountId === owner) ||
            ((o.accountId === owner) === (prev.accountId === owner) && o.lastActivityAt > prev.lastActivityAt)
          : o.lastActivityAt > prev.lastActivityAt)
      if (better) latest.set(o.key, o)
    }
    const observed = [...latest.values()]
    const seen = new Set<string>()
    for (const o of observed) {
      // agy's records hold no plan limits: the latest `agy usage` reading goes with them, read
      // again once a conversation has moved on since (at most every 10 minutes).
      if (o.agent === "antigravity") {
        if (o.lastActivityAt > d.agyLimits.at) refreshAntigravityLimits(d)
        if (o.usage && d.agyLimits.limits)
          o.usage = { ...o.usage, limits: d.agyLimits.limits, limitsSource: "reported" }
      }
      const rt = byNative.get(o.key) ?? (o.agent === "codex" ? matchCodexRollout(d, o) : undefined)
      if (rt) {
        applyObserved(d, rt, o)
        continue
      }
      if (!d.watchExternal || d.forgotten.has(o.nativeId, o.lastActivityAt)) continue
      // its folder is gone (a worktree that was removed, such as a finished review's): nothing
      // of it is left to show or open, so it isn't listed.
      if (!existsSync(o.cwd)) continue
      const id = externalId(o.key)
      seen.add(id)
      await upsertExternal(d, id, o)
    }
    for (const [id, info] of d.external) if (!seen.has(id)) dropExternal(d, info)
  } catch (e) {
    log("watch failed", String((e as Error)?.stack ?? e))
  } finally {
    d.watching = false
  }
}

function dropExternal(d: Daemon, info: SessionInfo) {
  d.external.delete(info.id)
  d.emit("session.removed", { id: info.id })
  if (info.repoPath) {
    void G.git(["update-ref", "-d", `refs/arco/snapshots/${info.id}`], { cwd: info.repoPath, allowFail: true }).catch(
      () => {},
    )
    scheduleConflictScan(d, info.repoPath)
  }
}

/** the agent arco didn't start with this id (or one it starts with), unless one of arco's own sessions has it. */
export function externalSession(d: Daemon, id: string): SessionInfo | undefined {
  if ([...d.runtimes.keys()].some((k) => k.startsWith(id))) return undefined
  return d.external.get(id) ?? [...d.external.values()].find((s) => s.id.startsWith(id))
}

/**
 * takes an agent arco didn't start off the list. it isn't arco's to stop or delete: its conversation stays where its
 * agent keeps it, and it's listed again once it goes on.
 */
export function forgetExternal(d: Daemon, info: SessionInfo) {
  if (info.status === "working") {
    const where = info.meta.where ? ` in ${info.meta.where}` : ""
    throw new ArcoError(
      "external_session",
      `${info.id} is working${where}, and arco didn't start it, so it can't stop it there: take it off the list once it's done.`,
    )
  }
  d.forgotten.forget(info.agentSessionId, Math.max(Date.now(), info.lastActivityAt ?? 0))
  dropExternal(d, info)
}

/** Codex picks its own thread id; its rollout appears in the session's worktree right after launch. */
export function matchCodexRollout(d: Daemon, o: Observed): Runtime | undefined {
  let best: Runtime | undefined
  for (const rt of d.runtimes.values()) {
    const i = rt.info
    if (i.agent !== "codex" || i.agentSessionId || !rt.pty || !samePath(i.worktreePath, o.cwd)) continue
    if (o.startedAt !== null && o.startedAt < i.updatedAt - 120_000 && o.startedAt < i.createdAt - 10_000) continue
    if (!best || i.createdAt > best.info.createdAt) best = rt
  }
  return best
}

export function applyObserved(d: Daemon, rt: Runtime, o: Observed) {
  const p: Partial<SessionInfo> = {}
  const meta: Record<string, unknown> = {}
  if (!rt.info.agentSessionId) p.agentSessionId = o.nativeId
  if (usageChanged(rt.info.meta.usage as UsageInfo | undefined, o.usage)) meta.usage = o.usage
  if (!rt.info.meta.transcriptPath && o.source.endsWith(".jsonl")) meta.transcriptPath = o.source
  // Claude's hooks are already exact; Codex's notify only reports turn ends; OpenCode has no hooks.
  const live = rt.pty && !rt.pty.exited && rt.phase === "agent"
  // hooks (Claude's, agy's) and ACP turns are exact; the records only fill in what they don't say.
  let turnEnded = false
  // a turn the records say ended since arco last counted one or gave the agent work, even if the
  // screen made it look idle first (then status alone shows no change).
  const counted = Math.max(Number(rt.info.meta.turnEndedAt ?? 0), Number(rt.info.meta.askedAt ?? 0))
  const ended = o.status === "waiting" && typeof o.turnEndedAt === "number" && o.turnEndedAt > counted
  // a new session reads as waiting in its records until its first turn: while it is starting that says
  // nothing yet, and its screen keeps deciding (the records can be read before it has shown anything).
  const nothingYet = rt.info.status === "starting" && o.status === "waiting" && !ended
  if (
    live &&
    adapterFor(rt.info.agent).statusSource !== "hooks" &&
    rt.info.meta.transport !== "acp" &&
    o.status !== "idle" &&
    !nothingYet
  ) {
    if (!rt.recordsStatus) {
      rt.recordsStatus = true
      meta.statusSource = rt.info.agent === "codex" ? "notify+records" : "records"
    }
    // Codex's hooks say when turns start and end and when it asks; a turn that failed ends with no
    // hook, and only the records say so.
    if (rt.codexHooks && !(ended && o.turnError)) {
      if (Object.keys(meta).length) p.meta = { ...rt.info.meta, ...meta }
      if (Object.keys(p).length) d.patch(rt, p)
      return
    }
    if (ended && o.turnError?.limit) {
      // it ended on the plan's usage limit: the records say so, whatever the screen shows now.
      rt.heardFromAgent = true
      const blocked = {
        ...rt.info.meta,
        ...meta,
        blocker: "usage limit",
        blockerFrom: "records",
        lastError: o.turnError.message,
      }
      d.patch(
        rt,
        { ...p, status: "waiting", attention: "input", meta: blocked },
        rt.info.meta.blocker === "usage limit" ? undefined : "blocked",
      )
      onLimit(d, rt, [o.turnError.message])
      afterTurn(d, rt)
      return
    }
    if (rt.info.meta.blockerFrom === "records" && (o.status === "working" || ended)) {
      // working again, or another turn ended without it (another model, or the limit reset): the
      // limit no longer holds.
      Object.assign(meta, { blocker: null, blockerFrom: null, lastError: null })
      p.attention = null
    } else if (rt.info.meta.blocker) {
      if (Object.keys(meta).length) d.patch(rt, { ...p, meta: { ...rt.info.meta, ...meta } })
      return
    }
    rt.heardFromAgent = true
    const status = o.status
    if (
      status !== rt.info.status &&
      (rt.info.status !== "starting" || ended || status === "working") &&
      !(rt.info.attention && status === "waiting")
    ) {
      p.status = status
      if (status === "working") p.attention = null
    }
    // records that say when turns end are exact (a session that hasn't taken a turn yet also reads
    // as waiting); otherwise a turn ended when the records stop showing it working.
    turnEnded = status === "waiting" && (o.turnEndedAt !== undefined ? ended : rt.info.status === "working")
  }
  if (Object.keys(meta).length) p.meta = { ...rt.info.meta, ...meta }
  if (Object.keys(p).length) d.patch(rt, p)
  if (turnEnded && o.turnError && !o.turnError.limit) failTurn(d, rt, o.turnError.type ?? "", o.turnError.message)
  if (turnEnded) afterTurn(d, rt)
}

export async function repoInfo(d: Daemon, cwd: string) {
  const hit = d.repoCache.get(cwd)
  if (hit && Date.now() - hit.at < 30_000) return hit
  let v = {
    at: Date.now(),
    repoPath: null as string | null,
    root: null as string | null,
    branch: null as string | null,
    baseRef: null as string | null,
  }
  if (existsSync(cwd)) {
    const repoPath = await G.mainRepoRoot(cwd).catch(() => null)
    if (repoPath) {
      const root = await G.worktreeRoot(cwd).catch(() => null)
      const branch = await G.currentBranch(root ?? cwd).catch(() => null)
      v = { ...v, repoPath, root, branch, baseRef: await G.inferBaseRef(root ?? cwd, branch).catch(() => null) }
    }
  }
  d.repoCache.set(cwd, v)
  return v
}

export async function upsertExternal(d: Daemon, id: string, o: Observed) {
  const prev = d.external.get(id)
  const repo = await repoInfo(d, o.cwd)
  const hookAttention = (prev?.meta.hookAttention as SessionInfo["attention"]) ?? null
  // the agent's own status, unless a hook told arco something since; else the records, with what hooks said.
  const fromAgent = o.statusFrom === "agent" && (o.statusAt ?? 0) >= Number(prev?.meta.hookAt ?? 0)
  const status = fromAgent ? o.status : hookAttention && o.status !== "idle" ? "waiting" : o.status
  const attention = fromAgent
    ? o.asks
      ? (hookAttention ?? "input")
      : null
    : status === "waiting"
      ? hookAttention
      : null
  const info: SessionInfo = {
    id,
    title: (o.title ?? path.basename(o.cwd)).slice(0, 80),
    kind: "external",
    agent: o.agent,
    accountId: o.accountId,
    repoPath: repo.repoPath,
    worktreePath: repo.root ?? o.cwd,
    branch: repo.repoPath ? (repo.branch ?? o.branch) : null,
    baseRef: repo.baseRef,
    status,
    attention,
    done: false,
    agentSessionId: o.nativeId,
    pid: null,
    exitCode: null,
    prompt: null,
    parentId: null,
    createdAt: o.startedAt ?? o.lastActivityAt,
    updatedAt: Date.now(),
    lastActivityAt: o.lastActivityAt,
    attached: 0,
    cols: 120,
    rows: 32,
    meta: {
      ...(prev?.meta ?? {}),
      external: true,
      where: o.where,
      cwd: o.cwd,
      statusSource: fromAgent ? "agent" : "records",
      running: o.running ?? null,
      usage: o.usage,
      source: o.source,
    },
  }
  const changed =
    !prev ||
    prev.status !== info.status ||
    prev.attention !== info.attention ||
    prev.title !== info.title ||
    prev.branch !== info.branch ||
    prev.lastActivityAt !== info.lastActivityAt ||
    usageChanged(prev.meta.usage as UsageInfo | undefined, o.usage)
  if (!changed) return
  d.external.set(id, info)
  d.emit("session.updated", info)
  if (info.repoPath && (!prev || prev.status !== info.status)) scheduleConflictScan(d, info.repoPath, 4000)
}
