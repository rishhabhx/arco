/**
 * Settings' Updates card: this arco's version and the newest, how it was installed (and so how it updates), and
 * whether arco looks for updates ([updates] check) and installs them on its own ([updates] auto). U, or a click on the
 * version, opens the update screen (offers/update.tsx).
 */
import { createSignal, For, onMount } from "solid-js"
import { VERSION, type InstallKind, type UserConfig } from "@arco/core"
import { packageManagerCommand } from "@arco/core/platform/release"
import { howToUpdate } from "@arco/core/platform/update-check"
import { C } from "../../ui/theme.ts"
import { Card } from "../../ui/card.tsx"
import { click } from "../../ui/mouse.ts"
import { openOffer, update } from "../../ui/offers.ts"
import { installKindNow } from "../../offers/update.tsx"

const KIND_TEXT: Record<InstallKind, string> = {
  npm: "npm, globally",
  bun: "bun, globally",
  pnpm: "pnpm, globally",
  yarn: "yarn, globally",
  npx: "a one-off npx run",
  project: "a project's node_modules",
  managed: "another package manager",
  standalone: "a single executable",
  source: "a source checkout",
}

export function UpdatesCard(props: {
  width: number
  nameW: number
  cfg: UserConfig["updates"]
  onToggle: (k: "check" | "auto") => void
}) {
  const [kind, setKind] = createSignal<InstallKind | null>(null)
  onMount(() => void installKindNow().then(setKind))

  const versionLine = () => {
    const u = update()
    if (u.busy) return { text: `updating: ${u.busy}`, fg: C.cyan }
    if (u.installed) return { text: `${u.installed} is installed · U restarts on it`, fg: C.green }
    if (u.newer?.newer)
      return { text: `${u.newer.latest} is out${u.newer.skipped ? " (skipped)" : ""} · U updates`, fg: C.accent }
    if (u.newer?.latest) return { text: "the newest · U looks again", fg: C.dim }
    return { text: "not looked for yet · U looks", fg: C.dim }
  }
  const howLine = () => {
    const k = kind()
    if (!k) return "finding out…"
    const pm = packageManagerCommand(k, "latest")
    const how = howToUpdate(k, "latest")
    return `${KIND_TEXT[k]} · ${pm ? pm.join(" ") : how.self ? "arco update downloads it, checked against its checksum" : how.command}`
  }
  const rows = () => [
    {
      key: "v",
      name: "look for updates",
      on: props.cfg.check,
      hint: "asks the npm registry about every six hours; tells it nothing else",
      toggle: () => props.onToggle("check"),
    },
    {
      key: "y",
      name: "install them on their own",
      on: props.cfg.auto,
      hint: "then the header offers to restart; off: arco asks first",
      toggle: () => props.onToggle("auto"),
    },
  ]
  return (
    <Card title="Updates" icon="events" hint="U update  v y switch" width={props.width}>
      <text wrapMode="none" {...click(() => openOffer("update"))}>
        <span style={{ fg: C.dim }}>{"U  version".padEnd(props.nameW + 12)}</span>
        <span style={{ fg: C.text }}>{`arco ${VERSION}  `}</span>
        <span style={{ fg: versionLine().fg }}>
          {versionLine().text.slice(0, Math.max(0, props.width - props.nameW - 30))}
        </span>
      </text>
      <text wrapMode="none">
        <span style={{ fg: C.dim }}>{"   installed with".padEnd(props.nameW + 12)}</span>
        <span style={{ fg: C.faint }}>{howLine().slice(0, Math.max(0, props.width - props.nameW - 16))}</span>
      </text>
      <For each={rows()}>
        {(r) => (
          <text wrapMode="none" {...click(r.toggle)}>
            <span style={{ fg: C.dim }}>{`${r.key}  ${r.name}`.padEnd(props.nameW + 12)}</span>
            <For each={[true, false]}>
              {(o) => (
                <span style={{ fg: r.on === o ? C.bg : C.text, bg: r.on === o ? C.accent : undefined }}>
                  {o ? " on " : " off "}
                </span>
              )}
            </For>
            <span style={{ fg: C.faint }}>{`  ${r.hint}`.slice(0, Math.max(0, props.width - props.nameW - 26))}</span>
          </text>
        )}
      </For>
    </Card>
  )
}
