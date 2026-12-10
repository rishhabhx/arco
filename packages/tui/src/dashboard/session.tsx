/** the selected session, in a card whose top edge says which it is: its terminal (1), its diff (2) or its activity (3). */
import type { BoxRenderable } from "@opentui/core"
import { Show } from "solid-js"
import { ChatView } from "../ui/chat/view.tsx"
import { CHAT_WRITING_HINT } from "../ui/chat/composer.tsx"
import { ADAPTERS } from "@arco/core"
import { AGENT_COLOR, ago, C, statusLook } from "../ui/theme.ts"
import { FramedCard, type Seg } from "../ui/card.tsx"
import { lead } from "../ui/icons.ts"
import { limitKnown, live } from "./shared.ts"
import { DiffView } from "./diff.tsx"
import { Details } from "./details.tsx"
import type { DashboardState } from "./state.ts"

export function SessionCard(p: { d: DashboardState }) {
  const d = p.d
  const { props, ordered, selected, mode, view, diffTurn, turns, resumeKey, mainW } = d
  const isChat = () => selected()?.meta.transport === "chat"
  const identity = (): Seg[] => {
    const s = selected()
    if (!s)
      return [{ text: ordered().length ? "no session selected" : `no agents in ${props.project.name} yet`, fg: C.dim }]
    const extra = [
      s.meta.role && `${s.meta.role} sub-agent of ${s.parentId}`,
      s.meta.taskType,
      s.meta.model,
      s.meta.effort,
    ]
      .filter(Boolean)
      .join(" · ")
    const where = s.branch ? `${lead("branch")}${s.branch}` : s.kind === "review" ? "review snapshot" : ""
    return [
      { text: s.title, fg: C.text },
      { text: `  ${ADAPTERS[s.agent].label}`, fg: AGENT_COLOR[s.agent] ?? C.text },
      ...(extra ? [{ text: ` · ${extra}`, fg: C.faint }] : []),
      ...(where ? [{ text: `  ${where}`, fg: C.dim }] : []),
      { text: `  ${s.id}`, fg: C.faint },
    ]
  }
  const badge = (): Seg[] =>
    mode() === "terminal" ? [{ text: isChat() ? " WRITING " : " TYPING ", fg: C.bg, bg: C.green }] : []
  const hint = () => {
    const s = selected()
    if (view() === "diff")
      return `[ ] file  { } turn${diffTurn() === null ? "" : ` (${diffTurn()} of ${turns().at(-1)?.n ?? "?"})`}  g refresh`
    if (view() === "activity") return "g refresh"
    if (isChat()) return mode() === "terminal" ? CHAT_WRITING_HINT : "⏎ write  w agent & model"
    if (mode() === "terminal") return "Ctrl+] back to the dashboard"
    if (!s) return "n new"
    if (s.kind === "external") return "A adopt into arco"
    // at its usage limit: w moves it to another account, model or agent.
    const elsewhere = s.meta.blocker === "usage limit" && s.kind === "task" ? "  w go on elsewhere" : ""
    if (live(s) && limitKnown(s)) return `⏎ type into it  ${resumeKey()}${elsewhere}`
    return live(s) ? `⏎ type into it${elsewhere}` : `R resume${elsewhere}`
  }
  return (
    <FramedCard
      width={mainW()}
      title={identity()}
      right={badge()}
      hint={hint()}
      accent={mode() === "terminal"}
      grow
      pad={0}
    >
      <Show when={view() === "terminal"}>
        <Show when={selected()?.kind === "external"}>
          <box flexDirection="column" paddingLeft={1} paddingRight={1} flexShrink={0}>
            <text
              fg={C.text}
            >{`${ADAPTERS[selected()!.agent].label} is running ${selected()!.meta.where ? `in ${selected()!.meta.where}` : "outside arco"}.`}</text>
            <text fg={C.dim}>{`folder   ${String(selected()!.meta.cwd ?? selected()!.worktreePath)}`}</text>
            <text
              fg={C.dim}
            >{`status   ${statusLook(selected()!, 0).label}, last activity ${ago(selected()!.lastActivityAt)} ago (from its session records)`}</text>
            <text fg={C.dim}> </text>
            <text fg={C.dim}>arco didn't start this agent, so its terminal stays in that window.</text>
            <text fg={C.dim}>Its changes (2 diff) and conflicts with other agents are tracked here.</text>
            <text fg={C.dim}> </text>
            <text fg={C.accent}>
              {"A  adopt: continue this conversation in an arco terminal (close it there first)"}
            </text>
          </box>
        </Show>
        <Show when={isChat()}>
          <ChatView
            client={d.client}
            renderer={d.renderer}
            session={() => selected() ?? null}
            active={() =>
              view() === "terminal" && isChat() && !d.switching() && !d.dialog() && !d.prefsFor() && !d.picking()
            }
            typing={() => mode() === "terminal"}
            setTyping={(on) => (on ? d.setMode("terminal") : d.leaveTerminal())}
            onOpen={(id) => {
              d.setSelectedId(id)
              d.setView("terminal")
            }}
            flash={d.flash}
            placeholder={`ask ${props.project.name}'s arco agent: start work here, what's going on, review or merge…`}
            empty={() => [
              `${props.project.name}'s arco agent: it runs arco for you in this project, in a chat.`,
              "",
              "Ask it to start work here (on any agent, account and model), what's going on, or to review, hand off or merge a session. The sessions it starts show up on the left as they're made, and it hears when they finish or need you. w changes what it runs on, mid-conversation too.",
            ]}
          />
        </Show>
        <Show when={!selected()}>
          <box flexDirection="column" paddingLeft={1} flexShrink={0}>
            <text fg={C.dim}>
              {ordered().length ? "Choose a session on the left (↑↓)." : "Press n to start an agent."}
            </text>
          </box>
        </Show>
        <box
          ref={(r: BoxRenderable) => d.setHost(r)}
          flexGrow={1}
          overflow="hidden"
          backgroundColor={C.bg}
          paddingLeft={1}
          paddingRight={1}
        />
      </Show>
      <Show when={view() === "diff"}>
        <DiffView d={d} />
      </Show>
      <Show when={view() === "activity"}>
        <Details d={d} />
      </Show>
    </FramedCard>
  )
}
