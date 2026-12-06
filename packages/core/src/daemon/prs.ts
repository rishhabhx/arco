/** watching a session's pull request, and handing its news and queued messages to the agent between turns. */
import { existsSync } from "node:fs"
import type { Daemon } from "../daemon.ts"
import { type Runtime, type PrWatch, PR_MAX_COMMENT_WAKES, PR_MAX_FAILURES, log, queueOf } from "./shared.ts"
import { adapterFor, resolveArgv } from "../agents/adapters.ts"
import * as G from "../git/git.ts"
import { sessionPref } from "../platform/config.ts"
import {
  mergePrNews,
  prNews,
  prNotice,
  prPrompt,
  PR_FIELDS,
  readPr,
  wakesAgent,
  type PrNews,
  type PrSnapshot,
} from "../coordination/prwatch.ts"
import { roleOf } from "../coordination/subagents.ts"
import { notice } from "./notices.ts"
import { launch } from "./queue.ts"
import { inject } from "./review.ts"
import { untilReady } from "./restore.ts"
import { deliverAgentUpdates, hasAgentUpdates } from "./orchestrator.ts"

/** looks at each watched session's pull request, and passes on what changed. */
export async function watchPrs(d: Daemon) {
  if (d.prPolling || d.stopping || !Bun.which("gh")) return
  d.prPolling = true
  try {
    const cfg = d.config()
    for (const rt of [...d.runtimes.values()]) {
      const i = rt.info
      if (i.kind !== "task" || !i.branch || !i.repoPath || roleOf(i) || !existsSync(i.worktreePath)) continue
      if (!sessionPref(i.meta, "watchPr", cfg)) continue
      const pr = i.meta.pr as PrWatch | undefined
      if (pr && !pr.watching) continue
      // without a PR seen yet, only a branch pushed somewhere can have one.
      if (
        !pr &&
        !(
          await G.git(["config", "--get", `branch.${i.branch}.remote`], { cwd: i.worktreePath, allowFail: true })
        ).stdout.trim()
      )
        continue
      await lookAtPr(d, rt).catch((e) => log(`session ${i.id}: looking at its pull request: ${(e as Error).message}`))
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
export async function lookAtPr(d: Daemon, rt: Runtime): Promise<PrWatch | null> {
  const i = rt.info
  const prev = (i.meta.pr as PrWatch | undefined) ?? null
  const v = await gh(i.worktreePath, ["pr", "view", i.branch!, "--json", PR_FIELDS])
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
    d.setMeta(rt, { pr: next })
    if (stop && prev.snapshot) notice(d, rt, "pr", `PR #${prev.snapshot.number}: ${next.note}`)
    return next
  }
  const view = JSON.parse(v.out)
  if (!d.ghLogin || Date.now() - d.ghLogin.at > 3_600_000) {
    const u = await gh(i.worktreePath, ["api", "user", "--jq", ".login"])
    d.ghLogin = { at: Date.now(), login: u.code === 0 ? u.out.trim() || null : null }
  }
  const l = await gh(i.worktreePath, ["api", `repos/{owner}/{repo}/pulls/${view.number}/comments`])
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
  d.setMeta(rt, { pr: next })
  if (!news.length) return next
  d.store.addEvent(i.id, "pr_news", { number: snapshot.number, news: news.map((n) => n.type) })
  notice(
    d,
    rt,
    "pr",
    prNotice(snapshot, news) +
      (note && !news.some((n) => n.type === "merged" || n.type === "closed") ? `; ${note}` : ""),
  )
  // merged: the work landed.
  if (news.some((n) => n.type === "merged") && !rt.info.done) d.patch(rt, { done: true }, "done")
  // news not typed in yet (it was mid-turn) is kept, with this look's added to it.
  const held =
    typeof rt.info.meta.prPending === "string" && Array.isArray(rt.info.meta.prPendingNews)
      ? (rt.info.meta.prPendingNews as PrNews[])
      : []
  if (watching && (wake.length || held.length)) {
    const all = mergePrNews(held, news)
    if (all.length) {
      d.setMeta(rt, { prPending: prPrompt(snapshot, all), prPendingNews: all })
      void deliverPr(d, rt)
    } else d.setMeta(rt, { prPending: null, prPendingNews: null })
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
    launch(d, rt, { resume: true, setup: null, warm: [] })
    if (!(await untilReady(d, rt))) return
  }
  if (rt.info.meta.prPending !== text) return
  if (rt.delivering) return void (rt.deliverMissed = true)
  const news = rt.info.meta.prPendingNews ?? null
  d.setMeta(rt, { prPending: null, prPendingNews: null })
  rt.delivering = true
  try {
    await inject(d, rt, text, true)
    d.setMeta(rt, { askedAt: Date.now() })
    d.store.addEvent(i.id, "pr_woke", {})
  } catch (e) {
    // a dialog is up: keep it for later, with anything that came meanwhile.
    const since = Array.isArray(rt.info.meta.prPendingNews) ? (rt.info.meta.prPendingNews as PrNews[]) : []
    const all = Array.isArray(news) ? mergePrNews(news as PrNews[], since) : since
    const pr = (rt.info.meta.pr as PrWatch | undefined)?.snapshot
    d.setMeta(
      rt,
      all.length && pr
        ? { prPending: prPrompt(pr, all), prPendingNews: all }
        : { prPending: text, prPendingNews: news },
    )
    log(`session ${i.id}: pull request news not typed: ${(e as Error).message}`)
  } finally {
    delivered(d, rt)
  }
}
