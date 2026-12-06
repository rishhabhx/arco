/** the user's accounts, said for an agent choosing where to run work (list_accounts). */
import type { AccountOverview } from "../../daemon/handlers/accounts.ts"

/** when a time comes, said for an agent: the clock time and how long from now. */
export function untilText(at: number, now = Date.now()): string {
  const mins = Math.max(0, Math.round((at - now) / 60_000))
  const left = mins >= 60 ? `${Math.floor(mins / 60)}h ${mins % 60}m` : `${mins}m`
  const when = new Date(at).toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" })
  return `${when} (in ${left})`
}

/** the accounts, one line each, with their models under them: for an agent choosing where to run work. */
export function formatAccounts(rows: AccountOverview[], now = Date.now()): string {
  if (!rows.length) return "arco has no accounts."
  const lines: string[] = []
  for (const provider of [...new Set(rows.map((r) => r.provider))]) {
    const mine = rows.filter((r) => r.provider === provider)
    for (const r of mine) {
      const sign = r.signedIn === true ? "signed in" : r.signedIn === false ? "not signed in" : "sign-in unknown"
      const limit = r.limit.limited
        ? r.limit.resetAt
          ? `at its limit until ${untilText(r.limit.resetAt, now)}`
          : "at its limit (reset time unknown)"
        : r.limit.usedPercent !== null
          ? `${r.limit.usedPercent}% of its limit used`
          : "limit use unknown"
      const parts = [
        `${r.id}${r.isDefault ? " (default)" : ""}`,
        `${provider}${r.gateway ? ` via ${r.gateway}` : ""}`,
        r.installed ? null : "agent not installed",
        `${sign}${r.plan ? ` (${r.plan})` : ""}`,
        r.running ? `${r.running} running` : null,
        limit,
      ]
      lines.push(parts.filter(Boolean).join(" · "))
    }
    const models = mine[0]?.models
    if (models?.length) lines.push(`  ${provider} models: ${models.join(", ")}`)
  }
  return lines.join("\n")
}
