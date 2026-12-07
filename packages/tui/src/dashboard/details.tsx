/** the Activity view (3): the selected session's details, its usage and plan limits, and its events. */
import { For, Show } from "solid-js"
import { ADAPTERS, formatCount, summarizeUsage } from "@arco/core"
import { ago, C, statusLook } from "../ui/theme.ts"
import { limitRows } from "../ui/meters.ts"
import { lead, type IconName } from "../ui/icons.ts"
import type { DashboardState } from "./state.ts"

/** a section inside the main card: its title, a note, and a rule to the card's edge. */
function Section(p: { d: DashboardState; icon: IconName; title: string; note?: string }) {
  const text = () => `${lead(p.icon)}${p.title}`
  const rule = () => Math.max(2, p.d.mainW() - 4 - text().length - (p.note ? p.note.length + 2 : 0) - 1)
  return (
    <text flexShrink={0} wrapMode="none">
      <span style={{ fg: C.text }}>{text()}</span>
      <span style={{ fg: C.faint }}>{p.note ? `  ${p.note}` : ""}</span>
      <span style={{ fg: C.border }}>{" " + "─".repeat(rule())}</span>
    </text>
  )
}

export function Details(p: { d: DashboardState }) {
  const d = p.d
  const { selected, events, pane, probes, state } = d
  return (
    <scrollbox flexGrow={1}>
      <box flexDirection="column" paddingLeft={1} paddingRight={1} flexShrink={0}>
        <Show when={selected()} fallback={<text fg={C.dim}>No session selected.</text>}>
          {(() => {
            const s = selected()!
            // the account it runs on: who that is, as the agent said when asked or as its sign-in says.
            const probe = s.accountId ? probes()[s.accountId] : undefined
            const st = state.accounts.find((a) => a.id === s.accountId)?.status
            const email = st?.email ?? probe?.email ?? null
            const plan = st?.plan ?? probe?.plan ?? null
            const rows: [string, string][] = [
              ["status", `${statusLook(s, 0).label}  (status source: ${String(s.meta.statusSource ?? "?")})`],
              ["agent", `${ADAPTERS[s.agent].label}${s.accountId ? `  account ${s.accountId}` : ""}`],
              ...(email || plan
                ? [["signed in as", [email, plan].filter(Boolean).join(" · ")] as [string, string]]
                : []),
              ["worktree", s.worktreePath],
              ["branch", `${s.branch ?? "-"}  (base ${s.baseRef ?? "-"})`],
              ["agent session", s.agentSessionId ?? "unknown"],
              ["process", s.pid ? `pid ${s.pid}` : s.exitCode !== null ? `exited ${s.exitCode}` : "-"],
              ["views attached", String(s.attached)],
              ["last activity", s.lastActivityAt ? `${ago(s.lastActivityAt)} ago` : "-"],
            ]
            const own = summarizeUsage([s]).sessions[0]
            // limits its own record doesn't report (Claude Code's don't), or reported earlier: its account's, as the
            // agent said when asked.
            const accountLimits =
              probe?.limits?.length && (!own?.limits?.length || probe.at > (own.limitsAt ?? 0)) ? probe : null
            const u =
              own && accountLimits
                ? {
                    ...own,
                    limits: accountLimits.limits,
                    limitsSource: "reported" as const,
                    limitsAt: accountLimits.at,
                  }
                : own
            // usage in columns: labels on the left, numbers right-aligned in one column, a
            // meter per plan-limit window.
            const NUM = 9
            const tokenRows: [string, number][] = u?.tokens
              ? (
                  [
                    ["input", u.tokens.input],
                    ["output", u.tokens.output],
                    ["cache read", u.tokens.cacheRead],
                    ["cache write", u.tokens.cacheWrite],
                    ["reasoning", u.tokens.reasoning],
                  ] as [string, number][]
                ).filter(([k, n]) => n > 0 || k === "input" || k === "output")
              : []
            const lower = u && u.withTokens < u.sessions ? "≥" : ""
            const cost =
              u?.costUSD === null || !u
                ? "unknown"
                : `${u.costSource === "estimated" ? "~" : ""}$${u.costUSD.toFixed(2)}`
            const costNote =
              !u || u.costUSD === null
                ? `${ADAPTERS[s.agent].label} doesn't record it`
                : u.costSource === "estimated"
                  ? "estimated at API prices"
                  : u.costSource
            const limitsHead = u?.limits
              ? [
                  accountLimits ? `the account's, from ${ADAPTERS[s.agent].label}` : u.limitsSource,
                  u.limitsAt ? `${ago(u.limitsAt)} ago` : "",
                  (u.plan ?? plan) ? `${u.plan ?? plan} plan` : "",
                ]
                  .filter(Boolean)
                  .join(" · ")
              : ""
            const meterW = Math.max(10, Math.min(24, pane().cols - 16 - NUM - 24))
            return (
              // never squeezed by the events below (shrunk one-line rows round to zero height).
              <box flexDirection="column" flexShrink={0}>
                <Section d={d} icon="sessions" title="Session" />
                <For each={rows}>
                  {([k, v]) => (
                    <text flexShrink={0} wrapMode="none">
                      <span style={{ fg: C.dim }}>{k.padEnd(16)}</span>
                      <span style={{ fg: C.text }}>{v}</span>
                    </text>
                  )}
                </For>
                <Show when={s.prompt}>
                  <text
                    fg={C.dim}
                    wrapMode="none"
                  >{`prompt          ${s.prompt!.split("\n")[0]!.slice(0, pane().cols - 20)}`}</text>
                </Show>
                <Show when={u}>
                  <text flexShrink={0}> </text>
                  <Section d={d} icon="activity" title="Usage" note={u!.tokens ? u!.tokensSource : ""} />
                  <text flexShrink={0} wrapMode="none">
                    <span style={{ fg: C.dim }}>{"model".padEnd(16)}</span>
                    <span style={{ fg: C.text }}>{u!.models.join(", ") || String(s.meta.model ?? "unknown")}</span>
                  </text>
                  <Show
                    when={tokenRows.length}
                    fallback={
                      <text flexShrink={0} wrapMode="none">
                        <span style={{ fg: C.dim }}>{"tokens".padEnd(16)}</span>
                        <span style={{ fg: C.faint }}>{"unknown (no usage records yet)"}</span>
                      </text>
                    }
                  >
                    <For each={tokenRows}>
                      {([k, n]) => (
                        <text flexShrink={0} wrapMode="none">
                          <span style={{ fg: C.dim }}>{k.padEnd(16)}</span>
                          <span style={{ fg: C.text }}>{(lower + formatCount(n)).padStart(NUM)}</span>
                        </text>
                      )}
                    </For>
                  </Show>
                  <text flexShrink={0} wrapMode="none">
                    <span style={{ fg: C.dim }}>{"cost".padEnd(16)}</span>
                    <span style={{ fg: u!.costUSD === null ? C.faint : C.text }}>{cost.padStart(NUM)}</span>
                    <span style={{ fg: C.faint }}>{`   ${costNote}`}</span>
                  </text>
                  <text flexShrink={0}> </text>
                  <Section d={d} icon="limits" title="Plan limits" note={limitsHead} />
                  <Show
                    when={u!.limits?.length}
                    fallback={
                      <text
                        flexShrink={0}
                        fg={C.faint}
                        wrapMode="none"
                      >{`not reported by ${ADAPTERS[s.agent].label}`}</text>
                    }
                  >
                    <For each={limitRows(u!.limits, meterW)}>
                      {(l) => (
                        <text flexShrink={0} wrapMode="none">
                          <span style={{ fg: C.dim }}>{l.name.padEnd(16)}</span>
                          <Show when={l.bar} fallback={<span style={{ fg: C.border }}>{"░".repeat(meterW)}</span>}>
                            <span style={{ fg: l.bar!.color }}>{l.bar!.fill}</span>
                            <span style={{ fg: C.border }}>{l.bar!.track}</span>
                          </Show>
                          <span style={{ fg: l.bar ? C.text : C.faint }}>{`  ${l.used.padStart(NUM)}`}</span>
                          <span style={{ fg: C.faint }}>{`   ${l.reset}`}</span>
                        </text>
                      )}
                    </For>
                  </Show>
                </Show>
              </box>
            )
          })()}
        </Show>
        <text flexShrink={0}> </text>
        <Section d={d} icon="events" title="Events" note={events().length ? String(events().length) : "none yet"} />
        <For each={events()}>
          {(e) => (
            <text flexShrink={0} wrapMode="none">
              <span style={{ fg: C.faint }}>{new Date(e.ts).toLocaleTimeString() + "  "}</span>
              <span style={{ fg: C.text }}>{e.type}</span>
              <span style={{ fg: C.dim }}>{"  " + JSON.stringify(e.data).slice(0, Math.max(0, pane().cols - 30))}</span>
            </text>
          )}
        </For>
      </box>
    </scrollbox>
  )
}
