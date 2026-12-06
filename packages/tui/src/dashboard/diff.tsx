/** the Diff view (2): the files the session changed on the left, the selected file's patch on the right. */
import { For, Show } from "solid-js"
import { C, filetypeOf } from "../ui/theme.ts"
import { fileLead } from "../ui/icons.ts"
import { FILES_W } from "./shared.ts"
import type { DashboardState } from "./state.ts"
import { click } from "../ui/mouse.ts"

export function DiffView(p: { d: DashboardState }) {
  const { diff, diffIndex, setDiffIndex, syntax } = p.d
  return (
    <box flexDirection="row" flexGrow={1}>
      <box
        width={FILES_W}
        flexShrink={0}
        flexDirection="column"
        border={["right"]}
        borderColor={C.border}
        paddingLeft={1}
      >
        <Show when={diff()?.loading}>
          <text fg={C.dim}>Loading diff…</text>
        </Show>
        <Show when={diff()?.error}>
          <text fg={C.red}>{diff()!.error!}</text>
        </Show>
        <Show when={diff() && !diff()!.loading && !diff()!.error && diff()!.files.length === 0}>
          <text fg={C.dim}>No changes yet.</text>
        </Show>
        <For each={diff()?.files ?? []}>
          {(f) => {
            const idx = () => (diff()?.patches ?? []).findIndex((p) => p.path === f.path)
            const stat = ` +${f.additions ?? "?"} -${f.deletions ?? "?"}`
            const name = () => {
              const room = Math.max(4, FILES_W - 2 - 4 - fileLead(f.path).length - stat.length)
              return f.path.length > room ? "…" + f.path.slice(-(room - 1)) : f.path
            }
            return (
              <text wrapMode="none" {...click(() => idx() >= 0 && setDiffIndex(idx()))}>
                <span style={{ fg: idx() === diffIndex() ? C.accent : C.dim }}>
                  {idx() === diffIndex() ? "▸ " : "  "}
                </span>
                <span style={{ fg: f.status === "A" ? C.green : f.status === "D" ? C.red : C.yellow }}>
                  {f.status + " "}
                </span>
                <span style={{ fg: C.dim }}>{fileLead(f.path)}</span>
                <span style={{ fg: C.text }}>{name()}</span>
                <span style={{ fg: C.green }}>{` +${f.additions ?? "?"}`}</span>
                <span style={{ fg: C.red }}>{` -${f.deletions ?? "?"}`}</span>
              </text>
            )
          }}
        </For>
        <Show when={diff()?.truncated}>
          <text fg={C.yellow}>patch truncated at 512 KiB</text>
        </Show>
        <Show when={diff()?.held.length}>
          <text fg={C.yellow}>
            {`${diff()!.held.join(", ")}: in use by another program just now, shown as it was (g refreshes)`}
          </text>
        </Show>
      </box>
      <box flexGrow={1} overflow="hidden">
        <Show when={diff()?.patches[diffIndex()]}>
          <diff
            diff={diff()!.patches[diffIndex()]!.patch}
            view="unified"
            filetype={filetypeOf(diff()!.patches[diffIndex()]!.path)}
            syntaxStyle={syntax}
            showLineNumbers={true}
            addedBg="#12261e"
            removedBg="#2d1517"
            addedSignColor={C.green}
            removedSignColor={C.red}
            lineNumberFg={C.faint}
            width="100%"
            height="100%"
          />
        </Show>
      </box>
    </box>
  )
}
