/** accounts as the screens show them: how many sessions run on each, and who it's signed in as. */
import type { AccountInfo, AccountStatus } from "@arco/core"

export type AccountRow = AccountInfo & {
  running: number
  status?: AccountStatus
  /** a sign-in (or sign-out) still running for the account: its session. */
  signingIn?: string | null
}

/** "you@x.com · team", or what arco knows instead. */
export function whoIs(st: AccountStatus | undefined): { text: string; known: boolean } {
  if (!st) return { text: "checking…", known: false }
  if (st.signedIn === null) return { text: "sign-in unknown", known: false }
  if (!st.signedIn) return { text: "not signed in", known: false }
  return { text: [st.email ?? st.method ?? "signed in", st.plan].filter(Boolean).join(" · "), known: true }
}

/** "6 accounts · claude ×2 · codex · opencode", or that there are none. */
export function accountsLine(accounts: Pick<AccountInfo, "provider">[]): string {
  if (!accounts.length) return "no accounts yet"
  const by = new Map<string, number>()
  for (const a of accounts) by.set(a.provider, (by.get(a.provider) ?? 0) + 1)
  const parts = [...by].map(([p, n]) => (n > 1 ? `${p} ×${n}` : p))
  return `${accounts.length} account${accounts.length === 1 ? "" : "s"} · ${parts.join(" · ")}`
}
