/** reviews by another agent, and typing into an agent. */
import type { Daemon } from "../daemon.ts"
import { type Runtime, log, shortId } from "./shared.ts"
import { ArcoError } from "../protocol.ts"
import { adapterFor, detectAgents } from "../agents/adapters.ts"
import { resolveAccount } from "../accounts/accounts.ts"
import * as G from "../git/git.ts"
import { loadRepoConfig, loadUserConfig } from "../platform/config.ts"
import { loadSettings } from "../accounts/profiles.ts"
import { feedbackPrompt, pickReviewer, readReview, reviewPrompt } from "../coordination/review.ts"
import type { AgentKind, SessionInfo } from "../types.ts"
import { probeScreen, spawnAgent } from "./processes.ts"
import { busyByAccount, needKey } from "./accounts.ts"
import { launch } from "./queue.ts"
import { cancelRetry } from "./hooks.ts"
import { chatOf } from "./chat.ts"
import { createReviewFolder, repoParts, workspaceOf, type RepoPart, type Workspace } from "../coordination/workspace.ts"
import { snapshotRef } from "./parts.ts"

export async function startReview(
  d: Daemon,
  p: { id: string; agent?: AgentKind | "auto"; accountId?: string | null; autoApply?: boolean; model?: string },
) {
  const author = d.rt(p.id)
  const a = author.info
  const ws = workspaceOf(a)
  if (!a.repoPath && !ws) throw new ArcoError("not_a_repo", "Only sessions inside a git repository can be reviewed.")
  // in each repository it works in: a snapshot of the author's files (committed or not), and where its branch left
  // its base.
  const looks: { part: RepoPart; snapshot: string; base: string; changed: boolean }[] = []
  for (const part of repoParts(a)) {
    const snap = await G.snapshot(part.worktreePath, snapshotRef(a.id))
    const base =
      (part.baseRef && (await G.mergeBase(part.worktreePath, part.baseRef, snap.commit))) ?? snap.head ?? snap.commit
    const changed = !ws || (await G.changedFiles(part.worktreePath, base, snap.commit)).length > 0
    looks.push({ part, snapshot: snap.commit, base, changed })
  }
  if (ws && !looks.some((x) => x.changed))
    throw new ArcoError("nothing_to_review", `${a.id} hasn't changed anything in its repositories yet.`)
  const installed = Object.entries(await detectAgents())
    .filter(([k, v]) => v.installed && k !== "shell")
    .map(([k]) => k as AgentKind)
  // a task across several: the folder's arco.toml picks the reviewer; each repository's guidelines count.
  const cfg = loadRepoConfig(ws ? ws.root : a.repoPath!)
  const guidelines = ws
    ? [
        cfg.review.guidelines,
        ...ws.repos.map((r) => {
          const g = loadRepoConfig(r.repoPath).review.guidelines
          return g ? `In ${r.name}:\n${g}` : null
        }),
      ]
        .filter(Boolean)
        .join("\n\n") || null
    : cfg.review.guidelines
  // an explicit reviewer, then the repo's arco.toml, then the user's review profile, then auto.
  const prof = loadSettings().profiles.review
  const profAgent = prof.agent && prof.agent !== "auto" ? prof.agent : null
  const requested = p.agent && p.agent !== "auto" ? p.agent : cfg.review.agent !== "auto" ? cfg.review.agent : profAgent
  const agent = requested ?? pickReviewer(a.agent, installed)
  // the profile's model and effort were chosen for its agent.
  const model = p.model ?? (profAgent === agent ? prof.model : null)
  const effort = profAgent === agent ? prof.effort : null
  const account = resolveAccount(
    d.store,
    agent,
    p.accountId ?? (profAgent === agent && prof.account ? prof.account : "auto"),
    busyByAccount(d),
    a.accountId ? [a.accountId] : [],
  )
  needKey(d, account)
  const round = ((a.meta.reviewRounds as number) ?? 0) + 1

  const id = shortId()
  const slug = `review-${a.id}-${round}`
  // a task across several repositories is reviewed in a folder like its own: a snapshot of each repository.
  const where = ws
    ? await createReviewFolder({ root: ws.root, slug, sessionId: id, parts: looks }).then((f) => ({
        path: f.path,
        repoPath: null,
        baseRef: null,
        workspace: { root: ws.root, repos: f.repos } satisfies Workspace,
      }))
    : await G.createWorktree({
        repoRoot: a.repoPath!,
        slug,
        sessionId: id,
        detachAt: looks[0]!.snapshot,
        location: cfg.worktree.location ?? loadUserConfig().worktree.location,
      }).then((wt) => ({ path: wt.path, repoPath: a.repoPath, baseRef: looks[0]!.base, workspace: null }))
  const prompt = reviewPrompt({
    author: a,
    repos: looks.map((x) => ({ name: x.part.name, mergeBase: x.base, changed: x.changed })),
    guidelines,
  })
  const now = Date.now()
  const info: SessionInfo = {
    id,
    title: `review: ${a.title}`.slice(0, 80),
    kind: "review",
    agent,
    accountId: account?.id ?? null,
    repoPath: where.repoPath,
    worktreePath: where.path,
    branch: null,
    baseRef: where.baseRef,
    status: "starting",
    attention: null,
    done: false,
    agentSessionId: null,
    pid: null,
    exitCode: null,
    prompt,
    parentId: a.id,
    createdAt: now,
    updatedAt: now,
    lastActivityAt: null,
    attached: 0,
    cols: a.cols,
    rows: a.rows,
    meta: {
      statusSource: adapterFor(agent).statusSource,
      ownsWorktree: true,
      reviewOf: a.id,
      ...(where.workspace ? { workspace: where.workspace } : { snapshot: looks[0]!.snapshot }),
      round,
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
    },
  }
  d.store.insertSession(info)
  d.store.addEvent(a.id, "review_requested", { reviewer: id, agent, round })
  const rt = d.newRuntime(info)
  d.runtimes.set(id, rt)
  d.setMeta(author, {
    reviewRounds: round,
    latestReview: id,
    autoApply: p.autoApply ?? author.info.meta.autoApply ?? false,
  })
  launch(d, rt, { resume: false, setup: [] })
  return d.view(rt)
}

export function checkReview(d: Daemon, rt: Runtime) {
  if (rt.info.meta.reviewReady) return
  const review = readReview(rt.info.worktreePath)
  if (!review) return
  d.patch(rt, { done: true, meta: { ...rt.info.meta, reviewReady: true, verdict: review.verdict } }, "review_ready")
  d.pipelines.onReview(rt.info.id, review.verdict)
  const authorId = rt.info.parentId
  const author = authorId ? d.runtimes.get(authorId) : undefined
  if (!author) return
  d.setMeta(author, { reviewVerdict: review.verdict, reviewReadyId: rt.info.id })
  if (author.info.meta.autoApply && review.verdict === "changes_requested") {
    const rounds = (author.info.meta.reviewRounds as number) ?? 1
    if (rounds <= ((author.info.meta.maxReviewRounds as number) ?? 2))
      void applyReview(d, rt.info.id).catch((e) => log("auto apply failed", String(e)))
  }
}

export async function applyReview(d: Daemon, reviewId: string) {
  const rv = d.rt(reviewId)
  const review = readReview(rv.info.worktreePath)
  if (!review) throw new ArcoError("not_ready", "That review has not been written yet.")
  const author = rv.info.parentId ? d.runtimes.get(rv.info.parentId) : undefined
  if (!author) throw new ArcoError("not_found", "The reviewed session no longer exists.")
  const text = feedbackPrompt(rv.info.agent, review)
  if (!author.pty || author.pty.exited) {
    if (!adapterFor(author.info.agent).canResume(author.info))
      throw new ArcoError("not_running", "The author session is not running and cannot be resumed.")
    spawnAgent(d, author, true)
    await Bun.sleep(4000)
  }
  await inject(d, author, text, true)
  d.patch(author, { done: false, status: "working" }, "review_applied")
  return { ok: true }
}

/** type text into a session as if pasted, then optionally press Enter. */
export async function inject(d: Daemon, rt: Runtime, text: string, submit: boolean) {
  // a chat takes a message as a message: it runs when the turn before it is done.
  if (rt.info.meta.transport === "chat") return void chatOf(d, rt).send(text)
  if (!rt.pty || rt.pty.exited)
    throw new ArcoError("not_running", `Session ${rt.info.id} is not running.`, `arco resume ${rt.info.id}`)
  // given something to do: a retry arco was about to send isn't needed.
  cancelRetry(rt)
  // typing into a dialog answers it (Enter picks its default), so wait until the user has.
  await probeScreen(d, rt).catch(() => {})
  if (rt.info.meta.blocker && rt.info.meta.blocker !== "usage limit") {
    throw new ArcoError(
      "blocked",
      `${rt.info.id} is showing a ${String(rt.info.meta.blocker)} dialog; answer it first so arco doesn't type into it.`,
      `arco attach ${rt.info.id}`,
    )
  }
  const body = text.replace(/\r?\n/g, "\r")
  if (rt.mirror.bracketedPaste) rt.pty.write(`\x1b[200~${text}\x1b[201~`)
  else rt.pty.write(body)
  if (submit) {
    // Codex takes an Enter that closely follows pasted text as part of the paste (at 150 ms it
    // never submits); 800 ms after, it does. other agents don't mind the wait.
    await Bun.sleep(800)
    if (!rt.pty || rt.pty.exited) return
    rt.pty.write("\r")
  }
}
