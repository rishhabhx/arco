/**
 * Settings' Display card: arco's icons (plain symbols every font has, or Nerd Font icons) and arco's font, with a line
 * of the icons as they look. F opens the font screen (offers/font.tsx), which shows the font beside yours, gets it
 * when asked and puts back what it replaced.
 */
import { createEffect, createSignal, For, on } from "solid-js"
import { ARCO_FONT, fontHowTo, fontStatus } from "@arco/core/platform/font"
import { C } from "../../ui/theme.ts"
import { Card } from "../../ui/card.tsx"
import { iconStyle, setIconStyle } from "../../ui/icons.ts"
import { iconSample } from "../../ui/icon-sample.ts"
import { click } from "../../ui/mouse.ts"
import { offer, openOffer } from "../../ui/offers.ts"

type Flash = (text: string, error?: boolean) => void

/** i: plain symbols or Nerd Font icons. */
export function toggleIcons(flash: Flash) {
  const next = iconStyle() === "nerd" ? "plain" : "nerd"
  try {
    setIconStyle(next)
  } catch (e: any) {
    return flash(`icons: ${e?.message ?? e}`, true)
  }
  flash(
    next === "nerd"
      ? `Nerd Font icons: if you see boxes, your terminal's font has none (F shows ${ARCO_FONT.family}); i switches back`
      : "Plain symbols",
  )
}

export function DisplayCard(props: { width: number; nameW: number; flash: Flash }) {
  const [font, setFont] = createSignal(fontStatus())
  // the font screen changes it: read again when it closes.
  createEffect(
    on(
      offer,
      (o) => {
        if (!o) setFont(fontStatus())
      },
      { defer: true },
    ),
  )
  const fontLine = () => {
    const f = font()
    if (!f.installed) return { text: "not installed · F shows it beside yours, and gets it if you like", fg: C.yellow }
    if (f.inUse)
      return {
        text: `installed · ${f.terminal} uses it${f.before?.file ? ` · F puts back ${f.before.face ?? "the default"}` : ""}`,
        fg: C.green,
      }
    if (f.terminal)
      return { text: `installed · ${f.terminal} uses ${f.terminalFace ?? "its default"} · F switches it`, fg: C.text }
    return { text: `installed · ${fontHowTo()}`, fg: C.text }
  }
  const pad = () => "".padEnd(props.nameW + 2)
  return (
    <Card title="Display" icon="views" hint="i icons  F arco's font" width={props.width}>
      <text wrapMode="none" {...click(() => toggleIcons(props.flash))}>
        <span style={{ fg: C.dim }}>{"i  icons".padEnd(props.nameW + 2)}</span>
        <For each={["plain", "nerd"] as const}>
          {(o) => (
            <span style={{ fg: iconStyle() === o ? C.bg : C.text, bg: iconStyle() === o ? C.accent : undefined }}>
              {o === "plain" ? " plain symbols " : " Nerd Font icons "}
            </span>
          )}
        </For>
        <span style={{ fg: C.faint }}>{"  Nerd Font icons need a Nerd Font as the terminal's font"}</span>
      </text>
      <text wrapMode="none" {...click(() => openOffer("font"))}>
        <span style={{ fg: C.dim }}>{"F  font".padEnd(props.nameW + 2)}</span>
        <span style={{ fg: C.text }}>{` ${ARCO_FONT.family}  `}</span>
        <span style={{ fg: fontLine().fg }}>
          {fontLine().text.slice(0, Math.max(0, props.width - props.nameW - 24))}
        </span>
      </text>
      <text wrapMode="none" fg={C.faint}>
        {`${pad()} arco's font: by Anomaly, on Iosevka; ${ARCO_FONT.license} (${ARCO_FONT.home})`.slice(
          0,
          props.width - 4,
        )}
      </text>
      <text wrapMode="none">
        <span style={{ fg: C.dim }}>{"   looks like".padEnd(props.nameW + 3)}</span>
        <For each={iconSample(iconStyle())}>{(s) => <span style={{ fg: s.fg }}>{s.text}</span>}</For>
      </text>
    </Card>
  )
}
