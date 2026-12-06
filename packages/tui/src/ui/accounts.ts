/** Accounts as the screens show them: how many sessions run on each, and who it's signed in as. */
import type { AccountInfo, AccountStatus } from "@arco/core"

export type AccountRow = AccountInfo & {
  running: number
  status?: AccountStatus
  /** A sign-in (or sign-out) still running for the account: its session. */
  signingIn?: string | null
}

/** "you@x.com · team", or what arco knows instead. */
export function whoIs(st: AccountStatus | undefined): { text: string; known: boolean } {
  if (!st) return { text: "checking…", known: false }
  if (st.signedIn === null) return { text: "sign-in unknown", known: false }
  if (!st.signedIn) return { text: "not signed in", known: false }
  return { text: [st.email ?? st.method ?? "signed in", st.plan].filter(Boolean).join(" · "), known: true }
}
