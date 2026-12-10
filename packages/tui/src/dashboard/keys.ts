/** the dashboard's keys: typing into a terminal, the new-session form, and the keys of the dashboard itself. */
import path from "node:path"
import type { KeyEvent } from "@opentui/core"
import { keymap } from "@arco/core/platform/keybindings"
import { openInTerminal, resetFromText, sessionHome, type SessionInfo, TASK_TYPES } from "@arco/core"
import { AGENT_COLOR, clockAt, isSnoozed } from "../ui/theme.ts"
import { AGENTS, cycle, isDetachKey, limitKnown, live } from "./shared.ts"
import { FIELDS } from "./form.ts"
import type { DashboardState } from "./state.ts"

/** o: the session in a terminal window of its own, resumed first if it isn't running. */
function openExternal(d: DashboardState, s: SessionInfo) {
  return d.run("open", async () => {
    let cur = s
    if (!live(cur)) cur = await d.client.request("session.resume", { id: s.id })
    const r = openInTerminal(cur.id, cur.title, cur.worktreePath)
    d.flash(`Opened ${cur.id} in ${r.terminal}${cur.attached > 1 ? ` · ${cur.attached} views attached` : ""}`)
  })
}

/** what a key does on the dashboard. */
export function handleKey(d: DashboardState, pressed: KeyEvent) {
  const {
    accountChoices,
    applyType,
    client,
    confirm,
    dialog,
    diff,
    diffTurn,
    effortChoices,
    enterTerminal,
    flash,
    form,
    leaveTerminal,
    loadDiff,
    loadEvents,
    mode,
    modelChoices,
    move,
    openDialog,
    pane,
    picking,
    prefsFor,
    props,
    refreshAccounts,
    resizeSidebar,
    run,
    scope,
    selected,
    setConfirm,
    setDialog,
    setDiffIndex,
    setDiffTurn,
    setForm,
    setPicking,
    setPrefsFor,
    setScope,
    setSelectedId,
    setSwitching,
    setView,
    side,
    state,
    submitDialog,
    switching,
    targets,
    toggleAcross,
    turns,
    upsert,
    view,
    visibleSessions,
  } = d

  if (mode() === "terminal") {
    if (isDetachKey(pressed)) {
      leaveTerminal()
      pressed.stopPropagation()
    }
    return // everything else goes to the agent
  }

  if (switching() || prefsFor() || picking()) return // the switch, settings and pick dialogs read the keys
  // the key as the dashboard knows it, after keybindings.json: null when it does nothing now.
  const key = keymap().remap("dashboard", pressed) as KeyEvent | null
  // Ctrl+K: any session, in any project, by what it's called, its branch, agent, project or PR.
  if (key?.ctrl && key.name === "k" && !dialog()) {
    const all = [...state.sessions].sort(
      (x, y) => (y.lastActivityAt ?? y.updatedAt) - (x.lastActivityAt ?? x.updatedAt),
    )
    type W = { snapshot?: { number: number } | null } | null | undefined
    // a task across several repositories has one in each.
    const pr = (s: SessionInfo) =>
      (s.meta.prs ? Object.values(s.meta.prs as Record<string, W>) : [s.meta.pr as W])
        .map((w) => w?.snapshot?.number)
        .filter(Boolean)
        .map((n) => `#${n}`)
        .join(" ")
    return setPicking({
      title: "Find a session",
      empty: "No session matches.",
      items: all.map((s) => ({
        label: s.title,
        hint: [s.agent, path.basename(sessionHome(s) ?? ""), s.branch, pr(s) || null, s.id].filter(Boolean).join(" · "),
        words: `${s.worktreePath} ${s.status}`,
        fg: AGENT_COLOR[s.agent],
      })),
      pick: (i) => {
        const s = all[i]!
        setPicking(null)
        if (!visibleSessions().some((x) => x.id === s.id)) setScope("all")
        setSelectedId(s.id)
      },
    })
  }
  if (dialog()) {
    const f = FIELDS[form.field]
    if (pressed.name === "escape") setDialog(false)
    else if (pressed.name === "tab")
      setForm("field", (form.field + (pressed.shift ? FIELDS.length - 1 : 1)) % FIELDS.length)
    else if (pressed.name === "return") submitDialog()
    else if (f === "type" && (pressed.name === "left" || pressed.name === "right")) {
      applyType(
        cycle(
          TASK_TYPES.map((t) => t.id),
          form.type,
          pressed.name === "left" ? -1 : 1,
        ),
      )
    } else if (f === "agent" && pressed.name === "space" && form.agent !== "shell") {
      setForm("also", (l) => (l.includes(form.agent) ? l.filter((x) => x !== form.agent) : [...l, form.agent]))
    } else if (f === "agent" && (pressed.name === "left" || pressed.name === "right")) {
      applyType(form.type, cycle(AGENTS, form.agent, pressed.name === "left" ? -1 : 1))
    } else if (f === "model" && (pressed.name === "left" || pressed.name === "right")) {
      setForm("model", cycle(modelChoices(), form.model, pressed.name === "left" ? -1 : 1))
      // an effort the new model doesn't take goes back to the default.
      if (!effortChoices().includes(form.effort)) setForm("effort", "default")
    } else if (f === "effort" && effortChoices().length && (pressed.name === "left" || pressed.name === "right")) {
      setForm("effort", cycle(effortChoices(), form.effort, pressed.name === "left" ? -1 : 1))
    } else if (f === "repo" && pressed.name === "space") {
      toggleAcross()
    } else if (f === "repo" && (pressed.name === "left" || pressed.name === "right")) {
      setForm("target", (form.target + (pressed.name === "left" ? targets().length - 1 : 1)) % targets().length)
    } else if (f === "account" && (pressed.name === "left" || pressed.name === "right")) {
      setForm("account", cycle(accountChoices(), form.account, pressed.name === "left" ? -1 : 1))
    } else if (f === "worktree" && (pressed.name === "space" || pressed.name === "left" || pressed.name === "right"))
      setForm("worktree", (w) => !w)
    else return
    pressed.stopPropagation()
    return
  }

  // navigation mode owns the keyboard: no key may also reach a renderable that gains focus
  // during this handler (e.g. the dialog's prompt input opened by "n").
  pressed.stopPropagation()
  pressed.preventDefault()
  if (!key) return
  const s = selected()
  if (
    key.name !== "x" &&
    key.name !== "h" &&
    !(key.name === "m" && !key.shift) &&
    !(key.name === "a" && key.shift) &&
    !(key.name === "c" && key.shift)
  )
    setConfirm(null)
  if (key.sequence === "<" || key.sequence === ">") return resizeSidebar(side() + (key.sequence === ">" ? 4 : -4))
  // !: one of the project's scripts, run in this session's worktree.
  if (key.sequence === "!" && s) {
    return void run("scripts", async () => {
      const r = await client.request("script.list", { id: s.id })
      const names = Object.keys(r.scripts)
      if (!names.length) return flash('No [scripts] in arco.toml. Add some: [scripts] dev = "bun run dev"', true)
      setPicking({
        title: `Run in ${s.id}'s worktree`,
        empty: "No script matches.",
        items: names.map((n) => ({ label: n, hint: r.scripts[n] })),
        pick: (i) => {
          setPicking(null)
          void run("script", async () => {
            const o: SessionInfo = await client.request("script.run", {
              id: s.id,
              name: names[i],
              cols: pane().cols,
              rows: pane().rows,
            })
            upsert(o)
            setSelectedId(o.id)
            setView("terminal")
            flash(`${names[i]} runs in ${o.id}`)
          })
        },
      })
    })
  }
  // { }: one turn's changes, stepping back and forward; past either end, every change again.
  if (view() === "diff" && s && (key.sequence === "{" || key.sequence === "}")) {
    const ns = turns()
      .filter((t) => t.files !== null)
      .map((t) => t.n)
    if (!ns.length) return flash(`${s.id} has no turns to step through yet.`)
    const cur = diffTurn()
    const next =
      key.sequence === "}"
        ? cur === null
          ? ns[0]!
          : (ns.find((n) => n > cur) ?? null)
        : cur === null
          ? ns.at(-1)!
          : (ns.filter((n) => n < cur).at(-1) ?? null)
    setDiffTurn(next)
    return void loadDiff(s.id, next)
  }
  switch (key.name) {
    case "q":
      props.quit()
      return
    case "c":
      if (key.ctrl) return props.quit()
      // C: the worktrees of finished work, removed once it's said which.
      if (key.shift) {
        if (confirm() !== "\u0000clean") {
          return void run("clean up", async () => {
            const r = await client.request("clean", { dryRun: true })
            if (!r.go.length)
              return flash(
                `Nothing finished to clean up${r.keep.length ? `; ${r.keep.length} finished with uncommitted changes stay` : ""}.`,
              )
            setConfirm("\u0000clean")
            const mb = Math.round(r.bytes / 1e6)
            flash(
              `C again removes ${r.go.length} finished ${r.go.length === 1 ? "worktree" : "worktrees"} (${mb} MB): ${r.go.map((g: any) => g.id).join(", ")}${r.keep.length ? `; ${r.keep.length} with uncommitted changes stay` : ""}`,
            )
          })
        }
        setConfirm(null)
        return void run("clean up", async () => {
          const r = await client.request("clean", {})
          flash(
            `Removed ${r.go.length} finished ${r.go.length === 1 ? "worktree" : "worktrees"} (${Math.round(r.bytes / 1e6)} MB)`,
          )
        })
      }
      void run("conflicts", () => client.request("conflicts.scan", {})).then(() => flash("Conflict scan finished"))
      return
    case "down":
    case "j":
      return move(1)
    case "up":
    case "k":
      return move(-1)
    case "n":
      return openDialog()
    case "f":
      setScope((v) => (v === "all" ? "project" : "all"))
      return flash(scope() === "project" ? `Showing ${props.project.name} only` : "Showing every project")
    case "escape":
      return props.back()
    case "tab":
      return setView((v) => (v === "terminal" ? "diff" : v === "diff" ? "activity" : "terminal"))
    case "1":
      return setView("terminal")
    case "2":
      return setView("diff")
    case "3":
      return setView("activity")
  }
  if (!s) return
  // a chat: writing to it, what it runs on, its settings; stopping, snoozing, marking done or removing it.
  if (s.meta.transport === "chat" && !["return", "i", "w", "e", "d", "s", "z", "x"].includes(key.name))
    return flash(`${s.title} is a chat: ⏎ writes to it, w changes its agent, account or model.`)
  switch (key.name) {
    case "return":
    case "i":
      if (view() !== "terminal") setView("terminal")
      setTimeout(enterTerminal, 50)
      return
    case "o":
      return void openExternal(d, s)
    case "r":
      // held by its usage limit with a known reset: R has it go on then (or not).
      if (key.shift && limitKnown(s)) {
        const on = !s.meta.resumeAtReset
        return void run(on ? "resume at reset" : "cancel the resume", async () => {
          const v: SessionInfo = await client.request("session.resumeAtReset", { id: s.id, on })
          upsert(v)
          const r = v.meta.limitReset as { at: number } | null
          flash(
            on && r
              ? `${s.id} goes on at ${clockAt(r.at + 60_000)}, a minute after its limit resets · R cancels`
              : `${s.id} won't go on by itself · R schedules it again`,
          )
        })
      }
      if (key.shift) return void run("resume", async () => upsert(await client.request("session.resume", { id: s.id })))
      return void run("review", async () => {
        const rv: SessionInfo = await client.request("session.review", { id: s.id, agent: "auto" })
        upsert(rv)
        flash(`${rv.agent} is reviewing ${s.id} in ${rv.id}`)
      })
    case "a":
      if (key.shift) {
        if (s.kind !== "external") return flash(`${s.id} already runs in arco.`)
        const force = confirm() === `adopt:${s.id}`
        setConfirm(null)
        return void client.request("session.adopt", { id: s.id, force, cols: pane().cols, rows: pane().rows }).then(
          (adopted: SessionInfo) => {
            upsert(adopted)
            setSelectedId(adopted.id)
            setView("terminal")
            flash(`Continuing "${s.title}" in arco as ${adopted.id}`)
          },
          (e: any) => {
            if (e?.reason !== "still_active") return flash(`adopt: ${e?.message ?? e}`, true)
            setConfirm(`adopt:${s.id}`)
            flash(
              `${s.id} still looks active ${s.meta.where ? `in ${s.meta.where}` : "elsewhere"}. Close it there, or press A again to adopt anyway.`,
              true,
            )
          },
        )
      }
      return void run("apply review", async () => {
        const reviewId = s.kind === "review" ? s.id : (s.meta.reviewReadyId as string | undefined)
        if (!reviewId) throw new Error("No finished review for this session yet")
        await client.request("review.apply", { id: reviewId })
        flash("Review sent to the author")
      })
    case "m":
      if (s.kind === "external" || !s.branch) return flash(`${s.id} has no arco branch to merge.`)
      if (key.shift) {
        return void run("sync", async () => {
          const r: any = await client.request("session.sync", { id: s.id })
          if (r.status === "conflict")
            flash(
              `Conflicts in ${r.files.join(", ")}: ${r.sentToAgent ? "sent to the agent to resolve" : `resolve them in ${s.id} (R resumes it)`}`,
              true,
            )
          else
            flash(
              r.status === "merged"
                ? `Brought ${s.baseRef} into ${s.id}`
                : `${s.id} already has everything from ${s.baseRef}`,
            )
        })
      }
      if (confirm() !== `merge:${s.id}`) {
        setConfirm(`merge:${s.id}`)
        return flash(
          `Press m again to merge ${s.branch} into ${s.baseRef ?? "its base"} (uncommitted work is committed first).`,
        )
      }
      setConfirm(null)
      return void run("merge", async () => {
        const r: any = await client.request("session.merge", { id: s.id })
        if (r.status === "conflict")
          flash(
            `${s.id} conflicts with ${r.target} in ${r.files.join(", ")}; nothing changed. M brings ${r.target} in for the agent to resolve.`,
            true,
          )
        else
          flash(
            r.status === "merged"
              ? `Merged ${s.id} into ${r.target}${r.fastForward ? " (fast-forward)" : ""}`
              : `${s.id} is already in ${r.target}`,
          )
      })
    case "h":
      if (s.kind !== "task") return flash(`Only task sessions can be handed off; ${s.id} is a ${s.kind} session.`)
      if (confirm() !== `handoff:${s.id}`) {
        setConfirm(`handoff:${s.id}`)
        return flash(`Press h again to stop ${s.id} and continue its task with another agent in the same worktree.`)
      }
      setConfirm(null)
      return void run("handoff", async () => {
        const next: SessionInfo = await client.request("session.handoff", { id: s.id, agent: "auto" })
        upsert(next)
        setSelectedId(next.id)
        flash(`${next.agent} continues ${s.id} as ${next.id}`)
      })
    case "w":
      if (s.kind === "external") return flash(`arco didn't start ${s.id}; A adopts it, then w switches it.`, true)
      if (s.kind === "login" || s.agent === "shell") return flash(`${s.id} has no account or model to switch.`, true)
      void refreshAccounts()
      return setSwitching(s.id)
    case "e":
      if (s.kind === "external") return flash(`arco didn't start ${s.id}; A adopts it, then e sets what it does.`, true)
      if (s.kind === "login") return flash(`${s.id} is a sign-in; it has no settings.`, true)
      return setPrefsFor(s.id)
    case "d":
      return void run("done", async () => upsert(await client.request("session.done", { id: s.id, done: !s.done })))
    case "s":
      return void run("stop", () => client.request("session.stop", { id: s.id }))
    case "g":
      if (view() === "diff") void loadDiff(s.id)
      if (view() === "activity") void loadEvents(s.id)
      return
    case "]":
      return setDiffIndex((i) => Math.min((diff()?.patches.length ?? 1) - 1, i + 1))
    case "[":
      return setDiffIndex((i) => Math.max(0, i - 1))
    case "z": {
      if (isSnoozed(s))
        return void run("snooze", async () => upsert(await client.request("session.snooze", { id: s.id, until: null })))
      // z: an hour; Z: until the next 9 in the morning.
      const until = key.shift
        ? (resetFromText("resets 9am")?.at ?? Date.now() + 12 * 3_600_000)
        : Date.now() + 3_600_000
      return void run("snooze", async () => {
        upsert(await client.request("session.snooze", { id: s.id, until }))
        flash(
          `${s.id} is snoozed until ${new Date(until).toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" })}; it wakes early if it needs you · z brings it back`,
        )
      })
    }
    case "x":
      if (confirm() !== s.id) {
        setConfirm(s.id)
        flash(
          s.kind === "external"
            ? `Press x again to take ${s.id} off the list (arco didn't start it: its conversation stays, and it's listed again if it goes on).`
            : `Press x again to remove ${s.id} and its worktree (the branch is kept).`,
        )
        return
      }
      setConfirm(null)
      return void run("remove", async () => {
        const r = await client.request("session.remove", { id: s.id, worktree: true, deleteBranch: false })
        flash(r.external ? `${s.id} is off the list` : `Removed ${s.id}`)
      })
  }
}
