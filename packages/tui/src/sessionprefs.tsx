/**
 * One session's own settings (e on the dashboard): what it does when arco restarts and when its
 * usage limit resets. Each follows the default in Settings (5) unless set here, and a change
 * applies at once.
 */
import type { KeyEvent } from "@opentui/core"
import { useKeyboard } from "@opentui/solid"
import { createSignal, For } from "solid-js"
import { loadUserConfig, SESSION_PREFS, type ArcoClient, type SessionInfo, type SessionPref } from "@arco/core"
import { C } from "./theme.ts"

export const PREFS_W = 78
export const PREFS_H = 4 + SESSION_PREFS.length * 2

/** What each setting is called and does, here and in Settings. */
export const PREF_TEXT: Record<SessionPref, { name: string; hint: string }> = {
  continueAfterRestart: {
    name: "continue after arco restarts",
    hint: "resumes its conversation; a turn that was cut off is asked to go on",
  },
  resumeAtLimitReset: {
    name: "resume when its limit resets",
    hint: "a minute after the usage limit it hit resets, it's asked to go on",
  },
  notify: {
    name: "tell you when it needs you",
    hint: "a desktop notification and the bell (how: Settings, Notifications)",
  },
  watchPr: {
    name: "watch its pull request",
    hint: "failed checks, conflicts and reviewers' comments wake it; a merge marks it done",
  },
}

type Choice = "default" | "on" | "off"
const CHOICES: Choice[] = ["default", "on", "off"]

export function SessionPrefs(props: {
  client: ArcoClient
  session: SessionInfo
  left: number
  top: number
  onClose: () => void
  onChange: (next: SessionInfo, message: string) => void
  onError: (message: string) => void
}) {
  const s = () => props.session
  const [field, setField] = createSignal(0)
  const own = (k: SessionPref) => (s().meta.prefs as Partial<Record<SessionPref, boolean>> | undefined)?.[k]
  const choice = (k: SessionPref): Choice => (typeof own(k) === "boolean" ? (own(k) ? "on" : "off") : "default")
  const byDefault = (k: SessionPref) => loadUserConfig().sessions[k] !== false

  const set = async (k: SessionPref, c: Choice) => {
    try {
      const next: SessionInfo = await props.client.request("session.prefs", {
        id: s().id,
        prefs: { [k]: c === "default" ? null : c === "on" },
      })
      props.onChange(
        next,
        `${s().id}: ${PREF_TEXT[k].name}, ${c === "default" ? `as by default (${byDefault(k) ? "on" : "off"})` : c}`,
      )
    } catch (e: any) {
      props.onError(`settings: ${e?.message ?? e}`)
    }
  }

  useKeyboard((key: KeyEvent) => {
    key.stopPropagation()
    key.preventDefault()
    const n = SESSION_PREFS.length
    if (key.name === "escape" || key.name === "e" || key.name === "q") return props.onClose()
    if (key.name === "up" || key.name === "k" || (key.name === "tab" && key.shift))
      return setField((f) => (f + n - 1) % n)
    if (key.name === "down" || key.name === "j" || key.name === "tab") return setField((f) => (f + 1) % n)
    const d =
      key.name === "left" || key.name === "h"
        ? -1
        : key.name === "right" || key.name === "l" || key.name === "space" || key.name === "return"
          ? 1
          : 0
    if (!d) return
    const k = SESSION_PREFS[field()]!
    void set(k, CHOICES[(CHOICES.indexOf(choice(k)) + d + CHOICES.length) % CHOICES.length]!)
  })

  return (
    <box
      position="absolute"
      left={props.left}
      top={props.top}
      width={PREFS_W}
      height={PREFS_H}
      border
      borderStyle="rounded"
      borderColor={C.accent}
      title={` Settings for ${s().id} · ${s().title.slice(0, 40)} `}
      backgroundColor={C.panelAlt}
      flexDirection="column"
      paddingLeft={1}
      paddingRight={1}
    >
      <For each={SESSION_PREFS}>
        {(k, i) => {
          const on = () => field() === i()
          return (
            <>
              <text wrapMode="none">
                <span style={{ fg: on() ? C.accent : C.dim }}>
                  {(on() ? "▸ " : "  ") + PREF_TEXT[k].name.padEnd(30)}
                </span>
                <For each={CHOICES}>
                  {(c) => (
                    <span
                      style={{
                        fg: choice(k) === c ? C.bg : c === "default" ? C.dim : C.text,
                        bg: choice(k) === c ? (on() ? C.accent : C.dim) : undefined,
                      }}
                    >
                      {c === "default" ? ` default (${byDefault(k) ? "on" : "off"}) ` : ` ${c} `}
                    </span>
                  )}
                </For>
              </text>
              <text wrapMode="none" fg={C.faint}>
                {`    ${PREF_TEXT[k].hint}`.slice(0, PREFS_W - 4)}
              </text>
            </>
          )
        }}
      </For>
      <text> </text>
      <text wrapMode="none" fg={C.faint}>
        {"  ↑↓ setting  ←→ change  esc close    defaults for every session: esc, 5"}
      </text>
    </box>
  )
}
