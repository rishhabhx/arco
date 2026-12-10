/**
 * watching a session's pull requests (its one, or one in each repository of a task across several), and handing their
 * news and queued messages to the agent between turns.
 */
import { existsSync } from "node:fs"
import type { Daemon } from "../daemon.ts"
import {
  type Runtime,
  type PrWatch,
  PR_MAX_COMMENT_WAKES,
  PR_MAX_FAILURES,
  log,
  prWatches,
  prsState,
  queueOf,
} from "./shared.ts"
import { adapterFor, resolveArgv } from "../agents/adapters.ts"
import * as G from "../git/git.ts"
import { sessionPref } from "../platform/config.ts"
import {
  mergePrNews,
  prNews,
  prNotice,
  prsPrompt,
  PR_FIELDS,
  readPr,
  wakesAgent,
  type PrNews,
  type PrSnapshot,
} from "../coordination/prwatch.ts"
import { roleOf } from "../coordination/subagents.ts"
import { workspaceOf } from "../coordination/workspace.ts"
import type { SessionInfo } from "../types.ts"
import { notice } from "./notices.ts"
import { launch } from "./queue.ts"
import { inject } from "./review.ts"
import { untilReady } from "./restore.ts"
import { deliverAgentUpdates, hasAgentUpdates } from "./orchestrator.ts"

/** a branch whose pull request arco can watch, in one of a session's repositories ("" for a session in one). */
export interface PrTarget {
  repo: string
  worktreePath: string
  branch: string
}

/** the branches a session's pull requests would be on: its own, or each of a task's across several repositories. */
export function prTargets(i: SessionInfo): PrTarget[] {
  const ws = workspaceOf(i)
  if (ws)
    return ws.repos
      .filter((p) => p.branch && existsSync(p.worktreePath))
      .map((p) => ({ repo: p.name, worktreePath: p.worktreePath, branch: p.branch! }))
  return i.branch && i.repoPath && existsSync(i.worktreePath)
    ? [{ repo: "", worktreePath: i.worktreePath, branch: i.branch }]
    : []
}

const watchOf = (i: SessionInfo, repo: string) => prWatches(i).find((x) => x.repo === repo)?.watch ?? null

function setWatch(d: Daemon, rt: Runtime, repo: string, w: PrWatch) {
  if (!repo) return d.setMeta(rt, { pr: w })
  d.setMeta(rt, { prs: { ...((rt.info.meta.prs as Record<string, PrWatch> | null | undefined) ?? {}), [repo]: w } })
}

/** news held for the agent (it was mid-turn), by repository. */
function heldNews(i: SessionInfo): Record<string, PrNews[]> {
  if (typeof i.meta.prPending !== "string") return {}
  const n = i.meta.prPendingNews
  if (Array.isArray(n)) return { "": n as PrNews[] }
  return n && typeof n === "object" ? (n as Record<string, PrNews[]>) : {}
}

/** holds news for the agent, with the words it'll be told in; false: nothing to hold. */
function holdNews(d: Daemon, rt: Runtime, byRepo: Record<string, PrNews[]>): boolean {
  const list = Object.entries(byRepo)
    .map(([repo, news]) => ({ repo, news, pr: watchOf(rt.info, repo)?.snapshot }))
    .filter((x) => x.news.length && x.pr)
  if (!list.length) {
    d.setMeta(rt, { prPending: null, prPendingNews: null })
    return false
  }
  d.setMeta(rt, {
    prPending: prsPrompt(list.map((x) => ({ repo: x.repo, pr: x.pr!, news: x.news }))),
    prPendingNews: workspaceOf(rt.info) ? Object.fromEntries(list.map((x) => [x.repo, x.news])) : list[0]!.news,
  })
  return true
}

/** looks at each watched session's pull requests, and passes on what changed. */
export async function watchPrs(d: Daemon) {
  if (d.prPolling || d.stopping || !Bun.which("gh")) return
  d.prPolling = true
  try {
    const cfg = d.config()
    for (const rt of [...d.runtimes.values()]) {
      const i = rt.info
      if (i.kind !== "task" || roleOf(i) || !existsSync(i.worktreePath)) continue
      if (!sessionPref(i.meta, "watchPr", cfg)) continue
      for (const t of prTargets(i)) {
        const pr = watchOf(rt.info, t.repo)
        if (pr && !pr.watching) continue
        // without a PR seen yet, only a branch pushed somewhere can have one.
        if (
          !pr &&
          !(
            await G.git(["config", "--get", `branch.${t.branch}.remote`], { cwd: t.worktreePath, allowFail: true })
          ).stdout.trim()
        )
          continue
        await lookAtPr(d, rt, t).catch((e) =>
          log(`session ${i.id}: looking at its pull request${t.repo ? ` in ${t.repo}` : ""}: ${(e as Error).message}`),
        )
      }
    }
  } finally {
    d.prPolling = false
  }
}

export async function gh(cwd: string, args: string[]) {
  const p = Bun.spawn(resolveArgv(["gh", ...args]), {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
    windowsHide: true,
    env: { ...process.env, GH_PROMPT_DISABLED: "1", NO_COLOR: "1" },
  })
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  return { out, err, code }
}

/** one look at a session's pull request: news goes to the user, and what the agent should act on to it. */
export async function lookAtPr(d: Daemon, rt: Runtime, t: PrTarget): Promise<PrWatch | null> {
  const i = rt.info
  const prev = watchOf(i, t.repo)
  // in a task across several repositories, which one's pull request it is.
  const named = (s: string) => (t.repo ? `${t.repo} ${s}` : s)
  const v = await gh(t.worktreePath, ["pr", "view", t.branch, "--json", PR_FIELDS])
  if (v.code !== 0) {
    // no pull request for the branch: nothing to watch, and no failure.
    if (/no (open )?pull requests? found/i.test(v.err)) return prev
    if (!prev) return null
    const failures = prev.failures + 1
    const stop = failures >= PR_MAX_FAILURES
    const next: PrWatch = {
      ...prev,
      failures,
      watching: !stop,
      note: stop
        ? `stopped watching: gh failed ${failures} times in a row (${v.err.trim().split("\n").pop()})`
        : prev.note,
      at: Date.now(),
    }
    setWatch(d, rt, t.repo, next)
    if (stop && prev.snapshot) notice(d, rt, "pr", named(`PR #${prev.snapshot.number}: ${next.note}`))
    return next
  }
  const view = JSON.parse(v.out)
  if (!d.ghLogin || Date.now() - d.ghLogin.at > 3_600_000) {
    const u = await gh(t.worktreePath, ["api", "user", "--jq", ".login"])
    d.ghLogin = { at: Date.now(), login: u.code === 0 ? u.out.trim() || null : null }
  }
  const l = await gh(t.worktreePath, ["api", `repos/{owner}/{repo}/pulls/${view.number}/comments`])
  let lines: any[] = []
  try {
    lines = l.code === 0 ? JSON.parse(l.out) : []
  } catch {}
  const r = readPr(view, Array.isArray(lines) ? lines : [], d.ghLogin.login)
  // another PR on the branch than the one watched: it starts over.
  const base = prev?.snapshot && prev.snapshot.number === r.snap.number ? prev.snapshot : null
  const { news, seen } = prNews(base, r.snap, r.feedback)
  const snapshot: PrSnapshot = { ...r.snap, seen }
  let wakes = base && snapshot.head !== base.head ? 0 : (prev?.wakes ?? 0)
  const wake = news.filter(wakesAgent)
  if (wake.length && wake.every((n) => n.type === "feedback")) wakes++
  let watching = !news.some((n) => n.type === "merged" || n.type === "closed")
  let note: string | null = watching
    ? null
    : `stopped watching: the pull request was ${news.some((n) => n.type === "merged") ? "merged" : "closed"}`
  if (wakes > PR_MAX_COMMENT_WAKES) {
    watching = false
    note = `stopped watching: ${PR_MAX_COMMENT_WAKES} wakes for comments in a row without a push`
  }
  const next: PrWatch = { snapshot, watching, wakes, failures: 0, note, at: Date.now() }
  setWatch(d, rt, t.repo, next)
  if (!news.length) return next
  d.store.addEvent(i.id, "pr_news", {
    number: snapshot.number,
    news: news.map((n) => n.type),
    ...(t.repo ? { repo: t.repo } : {}),
  })
  notice(
    d,
    rt,
    "pr",
    named(prNotice(snapshot, news)) +
      (note && !news.some((n) => n.type === "merged" || n.type === "closed") ? `; ${note}` : ""),
  )
  // merged: the work landed (a task across several repositories: once each of its pull requests is in).
  if (news.some((n) => n.type === "merged") && prsState(rt.info) === "MERGED" && !rt.info.done)
    d.patch(rt, { done: true }, "done")
  // news not typed in yet (it was mid-turn) is kept, with this look's added to it.
  const held = heldNews(rt.info)
  if (watching && (wake.length || held[t.repo]?.length)) {
    if (holdNews(d, rt, { ...held, [t.repo]: mergePrNews(held[t.repo] ?? [], news) })) void deliverPr(d, rt)
  }
  return next
}

/**
 * what goes into the agent next, once it's between turns: news on its pull request, else the queue, else (the arco
 * agent) news on the sessions it started.
 */
export async function nextUp(d: Daemon, rt: Runtime) {
  if (typeof rt.info.meta.prPending === "string") return deliverPr(d, rt)
  if (queueOf(rt.info).length || !hasAgentUpdates(rt)) return deliverQueue(d, rt)
  return deliverAgentUpdates(d, rt)
}

/** the next queued message, typed in when the agent waits with nothing it asked the user. */
export async function deliverQueue(d: Daemon, rt: Runtime) {
  const q = queueOf(rt.info)
  const i = rt.info
  if (rt.delivering) return void (rt.deliverMissed = true)
  if (!q.length || d.stopping || !rt.pty || rt.pty.exited || i.status !== "waiting" || i.attention) return
  const [text, ...rest] = q
  d.setMeta(rt, { queue: rest })
  rt.delivering = true
  try {
    await inject(d, rt, text!, true)
    d.setMeta(rt, { askedAt: Date.now() })
    d.store.addEvent(i.id, "queue_sent", { left: rest.length })
  } catch (e) {
    // a dialog is up: it waits for the next chance.
    d.setMeta(rt, { queue: [text!, ...queueOf(rt.info)] })
    log(`session ${i.id}: queued message not typed: ${(e as Error).message}`)
  } finally {
    delivered(d, rt)
  }
}

/**
 * typing done. what came meanwhile goes in after the turn this started; it's tried again shortly
 * too, in case none started (nextUp does nothing while the agent works).
 */
export function delivered(d: Daemon, rt: Runtime) {
  rt.delivering = false
  if (!rt.deliverMissed) return
  rt.deliverMissed = false
  setTimeout(() => void nextUp(d, rt), 5000)
}

/**
 * types the news on its pull request into the agent: now if it's waiting, after its turn if it's
 * working, after resuming its conversation if it isn't running. not into one the user stopped.
 */
export async function deliverPr(d: Daemon, rt: Runtime) {
  const text = rt.info.meta.prPending
  if (typeof text !== "string" || d.stopping) return
  if (rt.delivering) return void (rt.deliverMissed = true)
  const i = rt.info
  if (i.status === "stopped" || rt.stopRequested || i.done)
    return d.setMeta(rt, { prPending: null, prPendingNews: null })
  // mid-turn, or asking the user something: after that.
  if (rt.pty && !rt.pty.exited && (i.status === "working" || i.status === "starting" || i.attention)) return
  if (!rt.pty || rt.pty.exited) {
    const adapter = adapterFor(i.agent)
    if (!existsSync(i.worktreePath) || !adapter.canResume(i)) return
    rt.mirror.write(`\x1b[2m[arco] news on its pull request: resuming its conversation\x1b[0m\r\n`)
    launch(d, rt, { resume: true, setup: [], warm: [] })
    if (!(await untilReady(d, rt))) return
  }
  if (rt.info.meta.prPending !== text) return
  if (rt.delivering) return void (rt.deliverMissed = true)
  const news = rt.info.meta.prPendingNews ?? null
  const taken = heldNews(rt.info)
  d.setMeta(rt, { prPending: null, prPendingNews: null })
  rt.delivering = true
  try {
    await inject(d, rt, text, true)
    d.setMeta(rt, { askedAt: Date.now() })
    d.store.addEvent(i.id, "pr_woke", {})
  } catch (e) {
    // a dialog is up: keep it for later, with anything that came meanwhile.
    const since = heldNews(rt.info)
    const all: Record<string, PrNews[]> = {}
    for (const repo of new Set([...Object.keys(taken), ...Object.keys(since)]))
      all[repo] = mergePrNews(taken[repo] ?? [], since[repo] ?? [])
    if (!holdNews(d, rt, all)) d.setMeta(rt, { prPending: text, prPendingNews: news })
    log(`session ${i.id}: pull request news not typed: ${(e as Error).message}`)
  } finally {
    delivered(d, rt)
  }
}

/** gh's way of saying the repository isn't on GitHub (no remote, or none GitHub knows). */
export const NO_GITHUB_REMOTE = /no git remotes found|none of the git remotes .* point to a known GitHub host/i
