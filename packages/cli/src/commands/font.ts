/** arco font: arco's font (OpenMono Nerd), whether it's installed and in use; installing it; using it; putting back what it replaced. */
import { ArcoError } from "@arco/core/protocol"
import {
  ARCO_FONT,
  fontHowTo,
  fontStatus,
  installFont,
  restoreFont,
  useFontInWindowsTerminal,
  windowsTerminalSettings,
} from "@arco/core/platform/font"
import { out } from "./shared.ts"
import type { CommandModule, OfflineCtx } from "./shared.ts"

/** arco font [install | use | restore] */
async function fontCommand({ rest, flags, json }: OfflineCtx): Promise<number> {
  const sub = rest[0] ?? "status"
  if (sub === "install") {
    if (!json)
      process.stderr.write(
        `Downloading ${ARCO_FONT.family} (about ${ARCO_FONT.megabytes} MB) from ${ARCO_FONT.home}…\n`,
      )
    const r = await installFont({ force: Boolean(flags.force) })
    const next = windowsTerminalSettings().length ? "Make it your terminal's font: arco font use" : fontHowTo()
    out(json, { installed: r.dir, files: r.files, already: r.already, next }, () =>
      [
        r.already
          ? `${ARCO_FONT.family} is already installed (${r.dir}).`
          : `Installed ${ARCO_FONT.family} ${ARCO_FONT.version} for you in ${r.dir} (${ARCO_FONT.license}).`,
        "arco now draws Nerd Font icons (Settings, Display: i switches back).",
        next,
      ].join("\n"),
    )
    return 0
  }
  if (sub === "use") {
    if (!fontStatus().installed)
      throw new ArcoError("not_installed", `${ARCO_FONT.family} isn't installed yet.`, "arco font install")
    const r = useFontInWindowsTerminal()
    out(json, r, () =>
      [
        `Windows Terminal now uses ${ARCO_FONT.family}${r.before ? ` (it used ${r.before})` : ""}.`,
        `Its settings were kept in ${r.backup}. A terminal already open may need opening again.`,
      ].join("\n"),
    )
    return 0
  }
  if (sub === "restore") {
    const r = restoreFont()
    out(json, r, () =>
      [
        r.file ? `Windows Terminal uses ${r.face ?? "its own default font"} again.` : "",
        r.icons ? `arco draws ${r.icons === "nerd" ? "Nerd Font icons" : "plain symbols"} again.` : "",
        `${ARCO_FONT.family} stays installed.`,
      ]
        .filter(Boolean)
        .join("\n"),
    )
    return 0
  }
  if (sub !== "status")
    throw new ArcoError("invalid_arguments", `Unknown arco font command ${sub}: install, use or restore.`, "arco font")
  const s = fontStatus()
  out(json, s, () =>
    [
      `${s.family} (${ARCO_FONT.license}, ${ARCO_FONT.home}): ${s.installed ? `installed, ${s.installed}` : "not installed"}`,
      s.terminal
        ? `${s.terminal} uses ${s.terminalFace ?? "its own default font"}${s.inUse ? "" : s.installed ? " · arco font use switches it" : ""}`
        : fontHowTo(),
      s.installed ? "" : `arco font install gets it (about ${ARCO_FONT.megabytes} MB, for you only).`,
      s.before
        ? `arco font restore puts back ${s.before.file ? `${s.before.face ?? "the default font"}` : "the icons"} it replaced.`
        : "",
    ]
      .filter(Boolean)
      .join("\n"),
  )
  return 0
}

export const commands: CommandModule["commands"] = {}
export const offline: CommandModule["offline"] = { font: fontCommand }
