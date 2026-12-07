/**
 * the font screen: arco's font, OpenMono Nerd, offered and never fetched unasked. it puts what the terminal shows now
 * beside what it shows with arco's font (the font's name and arco's icons in both sets), then, if asked, downloads it,
 * installs it for this user and makes it Windows Terminal's font, which changes at once. what it replaced can be put
 * back from here (or arco font restore). it comes up on its own once, while the font isn't installed (not now: again
 * in a week; never: not again), and from Settings' Display card (F).
 */
import type { KeyEvent } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { createSignal, For, Show } from "solid-js"
import {
  ARCO_FONT,
  answerFontOffer,
  fontHowTo,
  fontStatus,
  installFont,
  restoreFont,
  useFontInWindowsTerminal,
} from "@arco/core/platform/font"
import { C, SPIN } from "../ui/theme.ts"
import { iconStyle, setIconStyle, type IconStyle } from "../ui/icons.ts"
import { iconSample } from "../ui/icon-sample.ts"
import { click } from "../ui/mouse.ts"
import { holdKeys } from "../ui/offers.ts"

const LABEL_W = 16

type Phase = { at: "ask" } | { at: "working"; text: string } | { at: "done"; text: string; error?: boolean }

export function FontOffer(props: { onClose: () => void }) {
  const dims = useTerminalDimensions()
  const width = () => Math.max(50, Math.min(88, dims().width - 4))
  const [status, setStatus] = createSignal(fontStatus())
  const [phase, setPhase] = createSignal<Phase>({ at: "ask" })
  const [tick, setTick] = createSignal(0)
  const spin = setInterval(() => setTick((t) => t + 1), 100)
  // the icons and font before this screen changed them, for "before" once they have.
  const was = { icons: iconStyle(), face: status().terminalFace }

  const faceNow = () => {
    const s = status()
    if (s.terminal) return s.terminalFace ?? `${s.terminal}'s default`
    return "your terminal's font"
  }
  const setLabel = (set: IconStyle) => (set === "nerd" ? "Nerd Font icons" : "plain symbols")

  const close = (answer?: "later" | "never") => {
    clearInterval(spin)
    if (answer) answerFontOffer(answer)
    props.onClose()
  }

  /** gets the font if it isn't here, and makes it the terminal's where arco can. */
  const getAndUse = async () => {
    const s = status()
    try {
      if (!s.installed) {
        setPhase({ at: "working", text: `downloading ${ARCO_FONT.family} (about ${ARCO_FONT.megabytes} MB)` })
        await installFont()
        setIconStyle("nerd")
      } else if (iconStyle() !== "nerd") setIconStyle("nerd")
      setStatus(fontStatus())
      if (!status().terminal) {
        return setPhase({
          at: "done",
          text: `${ARCO_FONT.family} is installed, and arco draws Nerd Font icons. ${fontHowTo()}`,
        })
      }
      if (!status().inUse) useFontInWindowsTerminal()
      setStatus(fontStatus())
      setPhase({
        at: "done",
        text: status().here
          ? `Windows Terminal now uses ${ARCO_FONT.family}, and arco draws Nerd Font icons: this is how it looks.`
          : `Windows Terminal now uses ${ARCO_FONT.family}, and arco draws Nerd Font icons. This terminal takes it in its own settings: ${fontHowTo()}`,
      })
    } catch (e: any) {
      setStatus(fontStatus())
      setPhase({ at: "done", text: e?.message ?? String(e), error: true })
    }
  }

  const putBack = () => {
    try {
      const r = restoreFont()
      if (r.icons) setIconStyle(r.icons)
      setStatus(fontStatus())
      setPhase({
        at: "done",
        text: [
          r.file ? `Windows Terminal uses ${r.face ?? "its own default font"} again` : "",
          r.icons ? `arco draws ${setLabel(r.icons)} again` : "",
        ]
          .filter(Boolean)
          .join(", ")
          .concat(`. ${ARCO_FONT.family} stays installed; F in Settings brings it back.`),
      })
    } catch (e: any) {
      setPhase({ at: "done", text: e?.message ?? String(e), error: true })
    }
  }

  /** what Enter does here: get it, use it, or close. */
  const primary = (): { key: string; label: string; run: () => void } => {
    const s = status()
    if (phase().at !== "ask") return { key: "⏎", label: "done", run: () => close() }
    if (!s.installed) return { key: "⏎", label: "get it and use it", run: () => void getAndUse() }
    if (s.terminal && !s.inUse) return { key: "⏎", label: `make it ${s.terminal}'s font`, run: () => void getAndUse() }
    if (iconStyle() !== "nerd") return { key: "⏎", label: "use Nerd Font icons", run: () => void getAndUse() }
    return { key: "⏎", label: "close", run: () => close() }
  }
  const buttons = () => {
    const out = [primary()]
    if (phase().at === "ask" && !status().installed) {
      out.push({ key: "n", label: "not now", run: () => close("later") })
      out.push({ key: "x", label: "don't ask again", run: () => close("never") })
    } else if (phase().at === "ask") out.push({ key: "esc", label: "close", run: () => close() })
    if (phase().at !== "working" && status().before)
      out.push({
        key: "b",
        label: `put back ${status().before?.file ? (status().before?.face ?? "the default font") : setLabel(status().before?.icons ?? "plain")}`,
        run: putBack,
      })
    return out
  }

  holdKeys((key: KeyEvent) => {
    if (phase().at === "working") return
    const b = buttons()
    if (key.name === "return") return b[0]!.run()
    if (key.name === "b" && status().before) return putBack()
    if (phase().at === "ask" && !status().installed) {
      if (key.name === "n" || key.name === "escape" || key.name === "q" || (key.ctrl && key.name === "c"))
        return close("later")
      if (key.name === "x") return close("never")
      return
    }
    if (key.name === "escape" || key.name === "q" || (key.ctrl && key.name === "c")) close()
  })

  const fit = (s: string, w: number) => (s.length > w ? `${s.slice(0, Math.max(0, w - 1))}…` : s)
  const colW = () => Math.floor((width() - 4 - LABEL_W) / 2)
  /** the font or the icons changed here: the table shows before and now. */
  const changed = () =>
    phase().at === "done" &&
    !(phase() as { error?: boolean }).error &&
    (iconStyle() !== was.icons || status().terminalFace !== was.face)

  return (
    <box
      position="absolute"
      left={0}
      top={0}
      width={dims().width}
      height={dims().height}
      backgroundColor={C.bg}
      alignItems="center"
      justifyContent="center"
    >
      <box
        border
        borderStyle="rounded"
        borderColor={C.accent}
        title={" arco's font "}
        titleAlignment="left"
        width={width()}
        flexDirection="column"
        paddingLeft={1}
        paddingRight={1}
      >
        <text fg={C.text} wrapMode="word">
          {`${ARCO_FONT.family} is arco's own font: a narrow, clear monospace by Anomaly, on Iosevka, with the Nerd Font icons arco's screens can draw. Nothing is downloaded unless you say so.`}
        </text>
        <text> </text>
        <text wrapMode="none">
          <span style={{ fg: C.faint }}>{"".padEnd(LABEL_W)}</span>
          <span style={{ fg: C.faint }}>{fit(changed() ? "BEFORE" : "NOW", colW()).padEnd(colW())}</span>
          <span style={{ fg: C.accent }}>
            {fit(changed() ? "NOW" : `WITH ${ARCO_FONT.family.toUpperCase()}`, colW())}
          </span>
        </text>
        <text wrapMode="none">
          <span style={{ fg: C.dim }}>{"font".padEnd(LABEL_W)}</span>
          <span style={{ fg: C.text }}>
            {fit(changed() ? (was.face ?? "the default") : faceNow(), colW()).padEnd(colW())}
          </span>
          <span style={{ fg: C.text }}>{fit(ARCO_FONT.family, colW())}</span>
        </text>
        <text wrapMode="none">
          <span style={{ fg: C.dim }}>{"icons".padEnd(LABEL_W)}</span>
          <span style={{ fg: C.text }}>
            {fit(setLabel(changed() ? was.icons : iconStyle()), colW()).padEnd(colW())}
          </span>
          <span style={{ fg: C.text }}>{fit("Nerd Font icons", colW())}</span>
        </text>
        <text> </text>
        <text wrapMode="none">
          <span style={{ fg: C.dim }}>{(changed() ? "before" : "now").padEnd(LABEL_W)}</span>
          <For each={iconSample(changed() ? was.icons : iconStyle())}>
            {(s) => <span style={{ fg: s.fg }}>{s.text}</span>}
          </For>
        </text>
        <text wrapMode="none">
          <span style={{ fg: C.dim }}>{(changed() ? "now" : "with it").padEnd(LABEL_W)}</span>
          <For each={iconSample("nerd")}>{(s) => <span style={{ fg: s.fg }}>{s.text}</span>}</For>
        </text>
        <Show when={!status().inUse && phase().at === "ask"}>
          <box flexDirection="row">
            <box width={LABEL_W} flexShrink={0} />
            <text fg={C.faint} wrapMode="word">
              {`boxes or gaps on this line are icons your font can't draw; ${ARCO_FONT.family} draws them`}
            </text>
          </box>
        </Show>
        <text> </text>
        <Show when={phase().at === "working"}>
          <text>
            <span style={{ fg: C.cyan }}>{SPIN[tick() % SPIN.length]}</span>
            <span style={{ fg: C.text }}>{` ${(phase() as { text: string }).text}…`}</span>
          </text>
        </Show>
        <Show when={phase().at === "done"}>
          <text fg={(phase() as { error?: boolean }).error ? C.red : C.green} wrapMode="word">
            {`${(phase() as { error?: boolean }).error ? "✗" : "✓"} ${(phase() as { text: string }).text}`}
          </text>
          <text> </text>
        </Show>
        <Show when={phase().at !== "working"}>
          <box flexDirection="row" height={1}>
            <For each={buttons()}>
              {(b, i) => (
                <box {...click(b.run)} backgroundColor={i() === 0 ? C.accent : C.panel} marginRight={2}>
                  <text fg={i() === 0 ? C.bg : C.text}>{` ${b.key} ${b.label} `}</text>
                </box>
              )}
            </For>
          </box>
        </Show>
        <text fg={C.faint} wrapMode="word">
          {`about ${ARCO_FONT.megabytes} MB from its release (${ARCO_FONT.home}) · installed for you only · ${ARCO_FONT.license}${status().terminal ? ` · ${status().terminal}'s settings are copied first` : ""}`}
        </text>
      </box>
    </box>
  )
}
