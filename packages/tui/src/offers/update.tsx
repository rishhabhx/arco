/**
 * a newer arco: the dashboard looks for one as it starts and every six hours after (core's platform/update-check.ts,
 * [updates] check), says so in the header of every tab, and shows this screen once when one is out: update now, not
 * now (again tomorrow), or skip that version. updating runs `arco update`'s own steps without leaving the dashboard
 * (npm, bun, pnpm or yarn, whichever installed arco, or a checked download), and agents keep running meanwhile. once
 * it's installed, restart runs the new arco in this terminal; the daemon follows as soon as no agent is mid-turn, and
 * its agents continue where they were. [updates] auto installs on its own and only asks to restart.
 */
import type { KeyEvent } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { compareVersions, loadUserConfig, updateArco, VERSION, type InstallKind } from "@arco/core"
import { packageManagerCommand } from "@arco/core/platform/release"
import { detectInstall } from "@arco/core/platform/update"
import { progressText } from "@arco/core/platform/download"
import {
  CHECK_EVERY_MS,
  checkForUpdate,
  howToUpdate,
  knownUpdate,
  noteStartedExecutable,
  onDiskVersion,
  skipVersion,
  updateChecksOn,
  updateLater,
} from "@arco/core/platform/update-check"
import { C, SPIN } from "../ui/theme.ts"
import { click } from "../ui/mouse.ts"
import { holdKeys, patchUpdate, update } from "../ui/offers.ts"

let kind: Promise<InstallKind> | null = null
/** how this arco was installed (asked once: it may ask npm). */
export const installKindNow = () => (kind ??= detectInstall().catch(() => "standalone" as InstallKind))

/** asks the registry (at most every six hours unless forced); with [updates] auto, installs what it finds. */
export async function lookForUpdate(force = false) {
  if (!force && !updateChecksOn()) return
  try {
    const n = await checkForUpdate({ force })
    patchUpdate({ newer: n, error: null })
    const u = update()
    if (n.newer && !n.skipped && !u.installed && !u.busy && loadUserConfig().updates.auto) {
      if (howToUpdate(await installKindNow(), n.latest!).self) await runUpdate(n.latest!)
    }
  } catch (e: any) {
    if (force) patchUpdate({ error: e?.message ?? String(e) })
  }
}

/**
 * looks now and every six hours, and every ten minutes whether the arco on disk was updated from elsewhere. what the
 * last check found shows at once. `first` settles once the first look has.
 */
export function watchUpdates(): { stop: () => void; first: Promise<void> } {
  noteStartedExecutable()
  patchUpdate({ newer: knownUpdate() })
  const first = lookForUpdate()
  const again = setInterval(() => void lookForUpdate(), CHECK_EVERY_MS)
  const disk = setInterval(async () => {
    const v = await onDiskVersion()
    if (v && compareVersions(v, VERSION) > 0 && !update().busy) patchUpdate({ installed: v })
  }, 10 * 60_000)
  return {
    stop: () => {
      clearInterval(again)
      clearInterval(disk)
    },
    first,
  }
}

/**
 * installs `version` (the latest by default) the way arco was installed, saying each step in the header. a download
 * cut short is kept: running it again carries on from there.
 */
export async function runUpdate(version = "latest") {
  if (update().busy) return
  patchUpdate({ busy: "starting", percent: null, error: null })
  try {
    const r = await updateArco(version, (line) => patchUpdate({ busy: line }), process.execPath, {
      quiet: true,
      progress: (p) =>
        patchUpdate({
          busy: `downloading ${version}: ${progressText(p)}`,
          percent: p.total ? Math.floor((p.done / p.total) * 100) : null,
        }),
    })
    patchUpdate({ busy: null, percent: null, installed: r.updated ? r.to : update().installed })
  } catch (e: any) {
    patchUpdate({ busy: null, percent: null, error: `${e?.message ?? e}${e?.next ? ` (${e.next})` : ""}` })
  }
}

const ago = (at: number | null) => {
  if (!at) return ""
  const m = Math.round((Date.now() - at) / 60_000)
  return m < 1 ? "just now" : m < 60 ? `${m} min ago` : `${Math.round(m / 60)} h ago`
}

interface Button {
  key: string
  label: string
  run: () => void
}

export function UpdateOffer(props: { onClose: () => void; onRestart: () => void }) {
  const dims = useTerminalDimensions()
  const width = () => Math.max(50, Math.min(84, dims().width - 4))
  const [install, setInstall] = createSignal<InstallKind | null>(null)
  const [checking, setChecking] = createSignal(false)
  const [tick, setTick] = createSignal(0)
  const spin = setInterval(() => setTick((t) => t + 1), 100)
  onCleanup(() => clearInterval(spin))
  onMount(() => void installKindNow().then(setInstall))

  const latest = () => update().newer?.latest ?? null
  const out = () => Boolean(update().newer?.newer)
  const how = () => (install() && latest() ? howToUpdate(install()!, latest()!) : null)
  const checkNow = async () => {
    setChecking(true)
    await lookForUpdate(true)
    setChecking(false)
  }
  if (!update().newer?.latest && updateChecksOn()) void checkNow()

  const title = () => {
    const u = update()
    if (u.installed) return ` arco ${u.installed} is installed `
    if (out()) return ` arco ${latest()} is out `
    return " arco's updates "
  }
  /** what the screen says, line by line. */
  const lines = (): { text: string; fg: string }[] => {
    const u = update()
    if (u.busy) return [{ text: `${SPIN[tick() % SPIN.length]} updating arco: ${u.busy}`, fg: C.cyan }]
    if (u.installed)
      return [
        { text: `✓ arco ${u.installed} is installed (this one is ${VERSION}).`, fg: C.green },
        {
          text: "Restarting closes this dashboard and opens it again on the new arco, in this terminal. The daemon restarts too as soon as no agent is mid-turn, and agents continue where they were.",
          fg: C.text,
        },
      ]
    if (checking())
      return [{ text: `${SPIN[tick() % SPIN.length]} asking the npm registry for arco's latest version`, fg: C.cyan }]
    const said: { text: string; fg: string }[] = []
    if (u.error) said.push({ text: `✗ ${u.error}`, fg: C.red })
    if (out()) {
      const h = how()
      const pm = install() ? packageManagerCommand(install()!, latest()!) : null
      said.push({ text: `You have ${VERSION}.`, fg: C.text })
      if (!h) said.push({ text: "Finding out how arco was installed…", fg: C.dim })
      else if (h.self)
        said.push({
          text: pm
            ? `arco was installed with ${pm[0]}, so it updates with: ${pm.join(" ")}`
            : "arco downloads it from the npm registry, checks it against the registry's checksum, and puts it in place of this one.",
          fg: C.text,
        })
      else said.push({ text: `This arco can't update itself (${install()}): ${h.command}`, fg: C.yellow })
      if (h?.self)
        said.push({ text: "Agents keep running while it installs; nothing restarts until you say so.", fg: C.dim })
    } else if (latest()) {
      said.push({
        text: `arco ${VERSION} is the newest (the registry has ${latest()}, ${ago(update().newer?.checkedAt ?? null)}).`,
        fg: C.text,
      })
    } else if (!updateChecksOn()) {
      said.push({
        text: "arco doesn't look for updates on its own ([updates] check in config.toml; v in Settings).",
        fg: C.dim,
      })
    } else said.push({ text: "arco hasn't heard from the npm registry yet.", fg: C.dim })
    return said
  }

  const later = () => {
    updateLater()
    props.onClose()
  }
  const skip = () => {
    if (latest()) skipVersion(latest()!)
    patchUpdate({ newer: knownUpdate() })
    props.onClose()
  }
  const buttons = (): Button[] => {
    const u = update()
    if (u.busy || checking()) return []
    if (u.installed)
      return [
        { key: "⏎", label: "restart now", run: props.onRestart },
        { key: "esc", label: "later", run: props.onClose },
      ]
    if (out()) {
      const h = how()
      return [
        ...(h?.self
          ? [{ key: "⏎", label: u.error ? "try again" : "update now", run: () => void runUpdate(latest()!) }]
          : []),
        { key: "n", label: "not now", run: later },
        { key: "s", label: `skip ${latest()}`, run: skip },
      ]
    }
    return [
      { key: "c", label: "look again", run: () => void checkNow() },
      { key: "esc", label: "close", run: props.onClose },
    ]
  }

  holdKeys((key: KeyEvent) => {
    const b = buttons()
    if (!b.length) {
      // while it installs, esc only hides the screen: the header keeps saying how it goes.
      if (key.name === "escape") props.onClose()
      return
    }
    if (key.name === "return") return b.find((x) => x.key === "⏎")?.run()
    const named = b.find((x) => x.key === key.name)
    if (named) return named.run()
    if (key.name === "escape" || key.name === "q" || (key.ctrl && key.name === "c"))
      return out() && !update().installed ? later() : props.onClose()
  })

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
        title={title()}
        titleAlignment="left"
        width={width()}
        flexDirection="column"
        paddingLeft={1}
        paddingRight={1}
      >
        <For each={lines()}>
          {(l) => (
            <text fg={l.fg} wrapMode="word">
              {l.text}
            </text>
          )}
        </For>
        <text> </text>
        <Show when={buttons().length}>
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
          {
            "arco asks the npm registry for its latest version about every six hours and tells it nothing else · Settings, Updates: v and y"
          }
        </text>
      </box>
    </box>
  )
}
