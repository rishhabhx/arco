/** Telling the user: notices gathered for a moment, then sent to the desktop, ntfy or a webhook. */
import path from "node:path"
import { appendFileSync } from "node:fs"
import type { Daemon } from "../daemon.ts"
import { type Runtime, NOTICE_GATHER_MS, NOTICE_REPEAT_MS, NOTICE_LOOKING_MS, log } from "./shared.ts"
import { sessionPref } from "../platform/config.ts"
import {
  desktopCommand,
  noticeText,
  notifyIcon,
  ntfyRequest,
  summarize,
  type Notice,
  type NotifyKind,
} from "../platform/notify.ts"
import { roleOf } from "../coordination/subagents.ts"

/** Something the user waits on happened in a session: tell them shortly, with whatever else happens meanwhile. */
export function notice(d: Daemon, rt: Runtime, kind: NotifyKind, text?: string) {
  // Sub-agents report to the agent that started them, not to the user.
  if (d.stopping || roleOf(rt.info)) return
  // Snoozed: quiet, unless it needs the user, which ends the snooze (whether or not it notifies).
  const snoozed = typeof rt.info.meta.snoozedUntil === "number" && rt.info.meta.snoozedUntil > Date.now()
  if (snoozed) {
    if (kind !== "approval" && kind !== "input" && kind !== "failed") return
    d.setMeta(rt, { snoozedUntil: null })
    d.store.addEvent(rt.info.id, "unsnoozed", { reason: kind })
  }
  const cfg = d.config()
  if (!sessionPref(rt.info.meta, "notify", cfg)) return
  if (kind === "finished" && !cfg.notify.finished) return
  const now = Date.now()
  for (const ch of rt.channels) if (ch.interactive && now - ch.claimedAt < NOTICE_LOOKING_MS) return
  // The same news: different news of one kind (two PR events) still goes out.
  const key = `${rt.info.id}:${kind}:${text ?? ""}`
  if (now - (d.lastNotice.get(key) ?? 0) < NOTICE_REPEAT_MS) return
  d.lastNotice.set(key, now)
  const n: Notice = {
    id: rt.info.id,
    kind,
    agent: rt.info.agent,
    title: rt.info.title,
    project: path.basename(rt.info.repoPath ?? rt.info.worktreePath),
    text: text ?? noticeText(rt.info, kind),
    at: now,
  }
  // The latest of each kind of news per session; news on a pull request adds up (each says what's new).
  d.notices = [
    ...d.notices.filter((x) => x.id !== n.id || x.kind !== n.kind || (n.kind === "pr" && x.text !== n.text)),
    n,
  ]
  d.store.addEvent(rt.info.id, "notified", { kind })
  if (!d.noticeTimer) d.noticeTimer = setTimeout(() => void sendNotices(d), NOTICE_GATHER_MS)
}

/** Sends what gathered: a desktop notification, and to the phone topic and webhook the user set. */
export async function sendNotices(
  d: Daemon,
  batch = d.notices,
): Promise<{ desktop: boolean; ntfy: string | null; webhook: string | null }> {
  if (batch === d.notices) {
    d.noticeTimer = null
    d.notices = []
  }
  const sent = { desktop: false, ntfy: null as string | null, webhook: null as string | null }
  if (!batch.length) return sent
  // Worded now, not when it happened: what came with it (when a limit resets) is known by now.
  batch = batch.map((n) => {
    const rt = d.runtimes.get(n.id)
    return rt && n.kind !== "pr" ? { ...n, text: noticeText(rt.info, n.kind) } : n
  })
  const cfg = d.config().notify
  const sum = summarize(batch)
  const urgent = batch.some((n) => n.kind !== "finished")
  // Tests read what would have been shown instead of a desktop notification.
  const record = process.env.ARCO_NOTIFY_LOG
  if (record) {
    appendFileSync(
      record,
      JSON.stringify({ ...sum, kinds: batch.map((n) => n.kind), ids: batch.map((n) => n.id) }) + "\n",
    )
    sent.desktop = true
  } else if (cfg.desktop) {
    const c = desktopCommand(process.platform, sum.title, sum.body, (b) => Boolean(Bun.which(b)), notifyIcon())
    if (c) {
      try {
        Bun.spawn(c.argv, {
          env: { ...process.env, ...c.env },
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
          windowsHide: true,
        })
        sent.desktop = true
      } catch (e) {
        log(`desktop notification: ${(e as Error).message}`)
      }
    }
  }
  const deliver = async (what: "ntfy" | "webhook", url: string, init: RequestInit) => {
    try {
      const r = await fetch(url, { ...init, signal: AbortSignal.timeout(8000) })
      sent[what] = r.ok ? "sent" : `${r.status} ${r.statusText}`
    } catch (e) {
      sent[what] = (e as Error).message
    }
    if (sent[what] !== "sent") log(`${what} notification: ${sent[what]}`)
  }
  const posts: Promise<void>[] = []
  if (cfg.ntfy) {
    const r = ntfyRequest(cfg.ntfy, sum, urgent)
    posts.push(deliver("ntfy", r.url, r.init))
  }
  if (cfg.webhook)
    posts.push(
      deliver("webhook", cfg.webhook, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: sum.title, body: sum.body, notices: batch }),
      }),
    )
  await Promise.all(posts)
  return sent
}
