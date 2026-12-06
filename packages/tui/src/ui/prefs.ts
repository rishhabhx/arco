/** a session's own settings, as the dashboard's settings dialog and the Settings tab name them. */
import type { SessionPref } from "@arco/core"

/** what each setting is called and does. */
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
  autoContinue: {
    name: "go on elsewhere at its limit",
    hint: "with the first account in Settings' list that can take it (W edits it); off: wait, or w",
  },
}
