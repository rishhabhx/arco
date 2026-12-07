/**
 * what the dashboard draws: the header, the sessions on the left, the selected session on the
 * right, the keys (or a message) at the bottom, and the dialogs over them. each part is a module
 * of this folder: header, sidebar, session (with diff and details), newsession.
 */
import { Show } from "solid-js"
import { C } from "../ui/theme.ts"
import { fitKeys } from "../ui/meters.ts"
import { Picker } from "../ui/picker.tsx"
import { Switcher, SWITCH_H, SWITCH_W } from "./switcher.tsx"
import { ModelPicker } from "../ui/chat/picker.tsx"
import { PREFS_H, PREFS_W, SessionPrefs } from "./prefs.tsx"
import { Header } from "./header.tsx"
import { Sidebar } from "./sidebar.tsx"
import { SessionCard } from "./session.tsx"
import { NewSession } from "./newsession.tsx"
import type { DashboardState } from "./state.ts"

export function DashboardView(p: { d: DashboardState }) {
  const d = p.d
  const {
    props,
    client,
    state,
    dims,
    mode,
    toast,
    flash,
    scope,
    selected,
    resumeKey,
    dialog,
    switching,
    setSwitching,
    prefsFor,
    setPrefsFor,
    picking,
    setPicking,
    dragging,
    setDragging,
    resizeSidebar,
    upsert,
    setSelectedId,
  } = d

  // ---- footer: the keys that fit, most useful first, back and quit always

  const keys = (): string[] => {
    const scopeKey = scope() === "all" ? `f ${props.project.name} only` : "f all projects"
    if (dialog()) return ["tab next field", "←/→ change", "⏎ start", "esc cancel"]
    if (switching() && selected()?.meta.transport === "chat") return ["←→ column", "↑↓ choose", "⏎ apply", "esc cancel"]
    if (switching()) return ["↑↓ field", "←/→ change", "⏎ switch", "esc cancel"]
    if (prefsFor()) return ["↑↓ setting", "←/→ change", "esc close"]
    if (picking()) return ["type to filter", "↑↓ choose", "⏎ pick", "esc close"]
    if (selected()?.kind === "external")
      return ["A adopt into arco", "↑↓ choose", "2 diff", "r review", "n new", scopeKey, "esc projects", "q quit"]
    return [
      "↑↓ choose",
      "⏎ type",
      "n new",
      "1 2 3 views",
      "w switch account/model",
      "e settings",
      "ctrl+k find",
      "! scripts",
      "r review",
      "a apply",
      "m merge",
      "M sync",
      "h hand off",
      "o open",
      "d done",
      "z snooze",
      "s stop",
      resumeKey(),
      "x remove",
      "C clean up",
      scopeKey,
      "< > sidebar",
      "esc projects",
      "q quit",
    ]
  }
  const footer = () =>
    mode() === "terminal"
      ? "typing into the agent · Ctrl+] back to the dashboard"
      : fitKeys(keys(), dims().width - 2, dialog() ? 1 : 2)
  return (
    <box flexDirection="column" width="100%" height="100%" backgroundColor={C.bg}>
      <Header d={d} />
      <box flexDirection="row" flexGrow={1}>
        <Sidebar d={d} />
        {/* the column between the cards is the sidebar's edge: drag it to resize. */}
        <box
          width={1}
          flexShrink={0}
          backgroundColor={dragging() ? C.accent : C.bg}
          onMouseDown={() => setDragging(true)}
          onMouseDrag={(e) => resizeSidebar(e.x)}
          onMouseDragEnd={() => setDragging(false)}
          onMouseUp={() => setDragging(false)}
        />
        <SessionCard d={d} />
      </box>

      <box height={1} flexShrink={0} flexDirection="row" backgroundColor={C.panelAlt} paddingLeft={1}>
        <Show
          when={toast()}
          fallback={
            <text fg={C.dim} wrapMode="none">
              {footer()}
            </text>
          }
        >
          <text fg={toast()!.error ? C.red : C.green} wrapMode="none">
            {toast()!.text}
          </text>
        </Show>
      </box>

      {/* switch a session to another account, model or effort */}
      <Show when={switching() && state.sessions.find((x) => x.id === switching() && x.meta.transport === "chat")}>
        <ModelPicker
          client={client}
          session={state.sessions.find((x) => x.id === switching())!}
          onClose={() => setSwitching(null)}
          flash={flash}
        />
      </Show>
      <Show when={switching() && state.sessions.find((x) => x.id === switching() && x.meta.transport !== "chat")}>
        <Switcher
          client={client}
          session={state.sessions.find((x) => x.id === switching())!}
          accounts={state.accounts}
          left={Math.max(2, Math.floor((dims().width - SWITCH_W) / 2))}
          top={Math.max(1, Math.floor((dims().height - SWITCH_H) / 2))}
          onClose={() => setSwitching(null)}
          onDone={(next, text) => {
            setSwitching(null)
            upsert(next)
            setSelectedId(next.id)
            flash(text)
          }}
          onError={(text) => flash(text, true)}
        />
      </Show>

      {/* a list to pick from: Ctrl+K, ! */}
      <Show when={picking()}>
        <Picker
          title={picking()!.title}
          items={picking()!.items}
          empty={picking()!.empty}
          width={Math.min(100, dims().width - 4)}
          height={Math.min(22, dims().height - 4)}
          left={Math.max(2, Math.floor((dims().width - Math.min(100, dims().width - 4)) / 2))}
          top={Math.max(1, Math.floor((dims().height - Math.min(22, dims().height - 4)) / 3))}
          onPick={(i) => picking()!.pick(i)}
          onClose={() => setPicking(null)}
        />
      </Show>

      {/* one session's own settings */}
      <Show when={prefsFor() && state.sessions.find((x) => x.id === prefsFor())}>
        <SessionPrefs
          client={client}
          session={state.sessions.find((x) => x.id === prefsFor())!}
          left={Math.max(2, Math.floor((dims().width - PREFS_W) / 2))}
          top={Math.max(1, Math.floor((dims().height - PREFS_H) / 2))}
          onClose={() => setPrefsFor(null)}
          onChange={(next, text) => {
            upsert(next)
            flash(text)
          }}
          onError={(text) => flash(text, true)}
        />
      </Show>

      <Show when={dialog()}>
        <NewSession d={d} />
      </Show>
    </box>
  )
}
