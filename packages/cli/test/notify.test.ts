/** What tells the user an agent needs them, in which words, and how each platform shows it. */
import { expect, test } from "bun:test"
import { desktopCommand, noticeKind, noticeText, ntfyRequest, summarize, type Notice } from "../../core/src/notify.ts"
import { holderCommand } from "../../core/src/awake.ts"

const st = (status: string, attention: string | null = null, meta: Record<string, unknown> = {}) => ({ status, attention, meta, kind: "task" }) as any

test("a change of state is news; the same state again is not", () => {
  expect(noticeKind(st("working"), st("waiting", "permission"))).toBe("approval")
  expect(noticeKind(st("waiting", "permission"), st("waiting", "permission"))).toBeNull()
  expect(noticeKind(st("working"), st("waiting", "input"))).toBe("input")
  expect(noticeKind(st("working"), st("waiting", "error"))).toBe("failed")
  expect(noticeKind(st("working"), st("failed"))).toBe("failed")
  expect(noticeKind(st("working"), st("waiting"))).toBe("finished")
  // Waiting from the start, or after a resume, is no finished turn.
  expect(noticeKind(st("starting"), st("waiting"))).toBeNull()
  // A usage limit is its own news, not "needs input".
  expect(noticeKind(st("working"), st("waiting", "input", { blocker: "usage limit" }))).toBe("limit")
  expect(noticeKind(st("waiting", "input", { blocker: "usage limit" }), st("waiting", "input", { blocker: "usage limit" }))).toBeNull()
  // Agents arco didn't start, and sign-ins, notify nobody.
  expect(noticeKind(st("working"), { ...st("waiting", "permission"), kind: "external" })).toBeNull()
  expect(noticeKind(st("working"), { ...st("waiting", "input"), kind: "login" })).toBeNull()
})

test("the words say who, and what it needs", () => {
  const s = { agent: "claude", title: "fix the login test", meta: {} } as any
  expect(noticeText(s, "approval")).toBe("claude needs your approval")
  expect(noticeText({ ...s, meta: { blocker: "folder trust" } }, "input")).toBe("claude needs you: folder trust")
  expect(noticeText(s, "finished")).toBe("claude finished its turn")
  const clock = (at: number) => new Date(at).toISOString().slice(11, 16)
  expect(noticeText({ ...s, meta: { limitReset: { at: Date.parse("2026-12-05T05:40:00Z") }, resumeAtReset: true } }, "limit", clock)).toBe("claude hit its usage limit; goes on at 05:41")
  expect(noticeText({ ...s, meta: { limitReset: { at: Date.parse("2026-12-05T05:40:00Z") } } }, "limit", clock)).toBe("claude hit its usage limit; resets 05:40")
  expect(noticeText(s, "limit")).toBe("claude hit its usage limit")
})

test("several at once make one notification", () => {
  const n = (kind: Notice["kind"], text: string, title: string): Notice => ({ id: title, kind, agent: "claude", title, project: "demo", text, at: 0 })
  expect(summarize([n("approval", "claude needs your approval", "fix it")])).toEqual({ title: "arco · claude needs your approval", body: "fix it (demo)" })
  const two = summarize([n("approval", "claude needs your approval", "a"), n("finished", "codex finished its turn", "b")])
  expect(two.title).toBe("arco · 1 of 2 agents need you")
  expect(two.body).toBe("claude needs your approval: a\ncodex finished its turn: b")
  expect(summarize([n("finished", "x", "a"), n("finished", "y", "b")]).title).toBe("arco · 2 agents finished their turns")
  // One session's news: the most pressing leads, whatever came first.
  const one = (kind: Notice["kind"], text: string): Notice => ({ id: "s1", kind, agent: "claude", title: "fix it", project: "demo", text, at: 0 })
  expect(summarize([one("finished", "claude finished its turn"), one("pr", "PR #12: checks passed")])).toEqual({ title: "arco · PR #12: checks passed", body: "fix it (demo)\nclaude finished its turn" })
})

test("the words never reach a command line a shell could read", () => {
  const nasty = `"; rm -rf ~; echo "$(whoami)`
  for (const platform of ["win32", "darwin"] as const) {
    const c = desktopCommand(platform, nasty, nasty, () => true)!
    expect(c.argv.join(" ")).not.toContain("rm -rf")
    expect(c.env).toEqual({ ARCO_NOTIFY_TITLE: nasty, ARCO_NOTIFY_BODY: nasty })
  }
  // notify-send takes them as arguments, with no shell in between.
  expect(desktopCommand("linux", "t", "b", () => true)!.argv).toEqual(["notify-send", "--app-name=arco", "t", "b"])
  expect(desktopCommand("linux", "t", "b", () => false)).toBeNull()
})

test("ntfy: the text is the body, the title an ASCII header", () => {
  const r = ntfyRequest("https://ntfy.sh/topic", { title: "arco · claude needs your approval", body: "fix it" }, true)
  expect(r.init.body).toBe("fix it")
  expect((r.init.headers as Record<string, string>).Title).toBe("arco ? claude needs your approval")
  expect((r.init.headers as Record<string, string>).Priority).toBe("high")
})

test("sleep is held by a helper that ends with the daemon", () => {
  expect(holderCommand("darwin", 42, () => true)).toEqual(["caffeinate", "-i", "-w", "42"])
  expect(holderCommand("linux", 42, () => true)).toEqual(["systemd-inhibit", "--what=sleep", "--who=arco", "--why=Agents are working", "--mode=block", "tail", "--pid=42", "-f", "/dev/null"])
  expect(holderCommand("linux", 42, () => false)).toBeNull()
  expect(holderCommand("win32", 42, () => true)).toBeNull()
})
