/**
 * arco's font: OpenMono Nerd (by Anomaly, on Iosevka, SIL Open Font License 1.1; openmono.com). arco draws Nerd Font
 * icons with it. `arco font install` downloads it from its own release (the checksum pinned here), installs it for
 * this user only, no administrator needed, with its license beside it, and turns arco's Nerd Font icons on.
 * `arco font use` makes it Windows Terminal's font (settings.json, a backup kept first); other terminals take it in
 * their own settings. nothing here runs unless asked: the dashboard offers it on a screen of its own, once, and the
 * answer is kept in ~/.arco/font.json with the font and icons it replaced, which `arco font restore` puts back.
 */
import path from "node:path"
import os from "node:os"
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { createHash } from "node:crypto"
import { ArcoError } from "../protocol.ts"
import { readZip } from "./zip.ts"
import { loadUserConfig, saveDisplay } from "./config.ts"
import { paths } from "./paths.ts"

export const ARCO_FONT = {
  family: "OpenMono Nerd",
  version: "1.001",
  url: "https://github.com/anomalyco/openmono/releases/download/v1.001/OpenMonoNerd-1.001.zip",
  sha256: "1ce41fc09ec180244ecc1c15d01da2b755fe49128c47964b8a23e7631dc0e667",
  /** about how much it downloads, for saying so before. */
  megabytes: 11,
  home: "https://openmono.com",
  license: "SIL Open Font License 1.1",
  /** each style's file, and the name Windows lists it under. */
  styles: [
    { file: "OpenMonoNerd-Regular.ttf", name: "OpenMono Nerd Regular" },
    { file: "OpenMonoNerd-Bold.ttf", name: "OpenMono Nerd Bold" },
    { file: "OpenMonoNerd-Italic.ttf", name: "OpenMono Nerd Italic" },
    { file: "OpenMonoNerd-BoldItalic.ttf", name: "OpenMono Nerd Bold Italic" },
  ],
}

/** where this user's fonts go: no administrator needed. */
export function userFontDir(platform = process.platform): string {
  // tests put fonts in a folder of their own.
  if (process.env.ARCO_FONT_DIR) return process.env.ARCO_FONT_DIR
  const home = os.homedir()
  if (platform === "win32")
    return path.join(process.env.LOCALAPPDATA ?? path.join(home, "AppData", "Local"), "Microsoft", "Windows", "Fonts")
  if (platform === "darwin") return path.join(home, "Library", "Fonts")
  return path.join(process.env.XDG_DATA_HOME ?? path.join(home, ".local", "share"), "fonts", "OpenMonoNerd")
}

/** where fonts for everyone are, where an administrator may have put it. */
function systemFontDirs(platform = process.platform): string[] {
  if (platform === "win32") return [path.join(process.env.WINDIR ?? "C:\\Windows", "Fonts")]
  if (platform === "darwin") return ["/Library/Fonts", "/System/Library/Fonts"]
  return ["/usr/share/fonts", "/usr/local/share/fonts", path.join(os.homedir(), ".local", "share", "fonts")]
}

/** a file named so in a folder or one level down (Linux keeps fonts in subfolders). */
function findFile(dir: string, file: string): string | null {
  const direct = path.join(dir, file)
  if (existsSync(direct)) return direct
  try {
    for (const d of readdirSync(dir, { withFileTypes: true })) {
      if (!d.isDirectory()) continue
      const inner = path.join(dir, d.name, file)
      if (existsSync(inner)) return inner
    }
  } catch {}
  return null
}

/** where arco's font is installed (its regular style), or null. `dirs` replaces where it looks (tests). */
export function fontInstalled(
  dirs = process.env.ARCO_FONT_DIR ? [userFontDir()] : [userFontDir(), ...systemFontDirs()],
): string | null {
  for (const dir of dirs) {
    const found = findFile(dir, ARCO_FONT.styles[0]!.file)
    if (found) return found
  }
  return null
}

/**
 * downloads arco's font, checks it against the pinned checksum, and installs its styles for this user: into their
 * fonts folder, listed for Windows in their part of the registry, Linux's font cache refreshed. its license goes
 * beside it. arco's icons are switched to Nerd Font ones. `url`, `sha256`, `dir` and `register` are for tests.
 */
export async function installFont(
  opts: { url?: string; sha256?: string; dir?: string; register?: boolean; icons?: boolean; force?: boolean } = {},
): Promise<{ dir: string; files: string[]; already: boolean }> {
  // there already (a terminal may hold its files open): nothing to download.
  const there = fontInstalled(opts.dir ? [opts.dir] : undefined)
  if (there && !opts.force) {
    if (opts.icons !== false) useNerdIcons()
    return { dir: path.dirname(there), files: [], already: true }
  }
  const url = opts.url ?? ARCO_FONT.url
  const res = await fetch(url, { redirect: "follow" }).catch((e: Error) => {
    throw new ArcoError("download_failed", `Couldn't download ${ARCO_FONT.family} from ${url}: ${e.message}`)
  })
  if (!res.ok)
    throw new ArcoError("download_failed", `Couldn't download ${ARCO_FONT.family}: ${url} answered ${res.status}.`)
  const zip = Buffer.from(await res.arrayBuffer())
  const sum = createHash("sha256").update(zip).digest("hex")
  if (sum !== (opts.sha256 ?? ARCO_FONT.sha256))
    throw new ArcoError(
      "checksum_mismatch",
      `The download of ${ARCO_FONT.family} isn't the file arco expects (sha256 ${sum}); nothing was installed.`,
    )
  const entries = readZip(zip)
  const dir = opts.dir ?? userFontDir()
  mkdirSync(dir, { recursive: true })
  const files: string[] = []
  for (const style of ARCO_FONT.styles) {
    const entry = entries.find((e) => e.name.endsWith(`/ttf/${style.file}`) || e.name === style.file)
    if (!entry) throw new ArcoError("bad_download", `The ${ARCO_FONT.family} download has no ${style.file}.`)
    const to = path.join(dir, style.file)
    writeFileSync(to, entry.data())
    files.push(to)
  }
  // the license travels with the font (OFL); on Windows the font folder takes fonts only, so it goes in arco's.
  const license = entries.find((e) => e.name.endsWith("OFL.txt"))
  if (license)
    writeFileSync(
      path.join(process.platform === "win32" && !opts.dir ? licenseDir() : dir, "OpenMono-OFL.txt"),
      license.data(),
    )
  const register = opts.register ?? !opts.dir
  if (register && process.platform === "win32") {
    for (const [i, style] of ARCO_FONT.styles.entries()) {
      Bun.spawnSync(
        [
          "reg",
          "add",
          "HKCU\\Software\\Microsoft\\Windows NT\\CurrentVersion\\Fonts",
          "/v",
          `${style.name} (TrueType)`,
          "/t",
          "REG_SZ",
          "/d",
          files[i]!,
          "/f",
        ],
        { stdout: "ignore", stderr: "ignore", windowsHide: true },
      )
    }
  }
  if (register && process.platform === "linux" && Bun.which("fc-cache"))
    Bun.spawnSync(["fc-cache", "-f", dir], { stdout: "ignore", stderr: "ignore", timeout: 30_000 })
  if (opts.icons !== false) useNerdIcons()
  return { dir, files, already: false }
}

/** arco's icons become Nerd Font ones; the set they were is remembered, to put back. */
function useNerdIcons() {
  const display = loadUserConfig().display
  if (display.icons === "nerd") return
  const memo = readMemo()
  saveMemo({ before: { ...memo.before, icons: display.icons } })
  saveDisplay({ ...display, icons: "nerd" })
}

// ---------------------------------------------------------------- what arco remembers about its font

interface FontMemo {
  /** the answer to the dashboard's offer of the font: not now (asked again in a week), or never. */
  offer?: { answer: "later" | "never"; at: number }
  /** what arco's font replaced: Windows Terminal's font (in that settings file) and arco's icons. */
  before?: { file?: string; face?: string | null; icons?: "plain" | "nerd" }
}

/** "not now": the dashboard offers the font again after this long. */
export const FONT_LATER_MS = 7 * 24 * 3600_000

const memoFile = () => path.join(paths.home, "font.json")

function readMemo(): FontMemo {
  try {
    const m = JSON.parse(readFileSync(memoFile(), "utf8"))
    return m && typeof m === "object" ? m : {}
  } catch {
    return {}
  }
}

function saveMemo(patch: FontMemo) {
  mkdirSync(paths.home, { recursive: true })
  writeFileSync(memoFile(), JSON.stringify({ ...readMemo(), ...patch }, null, 2))
}

/** whether the dashboard offers the font on its own: it isn't installed, and wasn't turned down (lately, or for good). */
export function fontOfferDue(now = Date.now(), installed = fontInstalled() !== null): boolean {
  if (installed) return false
  const o = readMemo().offer
  if (o?.answer === "never") return false
  return !(o?.answer === "later" && now - o.at < FONT_LATER_MS)
}

/** the answer to the dashboard's offer of the font. */
export function answerFontOffer(answer: "later" | "never", now = Date.now()) {
  saveMemo({ offer: { answer, at: now } })
}

/** what arco's font replaced, while it can be put back. */
export function fontBefore(): FontMemo["before"] | null {
  const b = readMemo().before
  return b && (b.icons || b.file) ? b : null
}

/**
 * puts back what arco's font replaced: Windows Terminal's font (only that setting: anything else changed in its
 * settings since stays) and arco's icons. the font stays installed.
 */
export function restoreFont(): { face: string | null | undefined; icons: "plain" | "nerd" | undefined; file?: string } {
  const b = fontBefore()
  if (!b) throw new ArcoError("nothing_to_restore", "arco hasn't changed your terminal's font or its icons.")
  if (b.file && existsSync(b.file)) setTerminalFace(b.file, b.face ?? null)
  if (b.icons) saveDisplay({ ...loadUserConfig().display, icons: b.icons })
  saveMemo({ before: undefined })
  return { face: b.face, icons: b.icons, file: b.file }
}

/** where the font's license is kept on Windows, whose fonts folder holds fonts only. */
function licenseDir(): string {
  const dir = path.join(paths.home, "fonts")
  mkdirSync(dir, { recursive: true })
  return dir
}

/** Windows Terminal's settings files on this machine (the Store build, Preview, and an unpackaged one). */
export function windowsTerminalSettings(): string[] {
  // tests name a settings file of their own ("" for none).
  const own = process.env.ARCO_TERMINAL_SETTINGS
  if (own !== undefined) return own && existsSync(own) ? [own] : []
  if (process.platform !== "win32") return []
  const local = process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local")
  return [
    path.join(local, "Packages", "Microsoft.WindowsTerminal_8wekyb3d8bbwe", "LocalState", "settings.json"),
    path.join(local, "Packages", "Microsoft.WindowsTerminalPreview_8wekyb3d8bbwe", "LocalState", "settings.json"),
    path.join(local, "Microsoft", "Windows Terminal", "settings.json"),
  ].filter((f) => existsSync(f))
}

/** a settings.json with comments or trailing commas taken out, for reading only. */
function stripJsonc(text: string): string {
  let out = ""
  let inString = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!
    if (inString) {
      out += c
      if (c === "\\") out += text[++i] ?? ""
      else if (c === '"') inString = false
      continue
    }
    if (c === '"') {
      inString = true
      out += c
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++
      out += "\n"
    } else if (c === "/" && text[i + 1] === "*") {
      i += 2
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++
      i++
    } else out += c
  }
  return out.replace(/,(\s*[}\]])/g, "$1")
}

/** the font face Windows Terminal's profiles use by default (profiles.defaults), or null when it sets none. */
export function terminalFontFace(file: string): string | null {
  try {
    const s = JSON.parse(stripJsonc(readFileSync(file, "utf8")))
    const d = s?.profiles?.defaults ?? {}
    const face = d.font?.face ?? d.fontFace
    return typeof face === "string" ? face : null
  } catch {
    return null
  }
}

/** what the terminal arco runs in uses for a font, where arco can read it (Windows Terminal), else null. */
export function terminalFont(): { terminal: string; file: string; face: string | null } | null {
  const file = windowsTerminalSettings()[0]
  return file ? { terminal: "Windows Terminal", file, face: terminalFontFace(file) } : null
}

/**
 * makes arco's font Windows Terminal's default font (profiles.defaults.font.face), keeping a copy of its settings
 * first. a settings file with comments is left alone (rewriting it would lose them): arco says what to set instead.
 */
export function useFontInWindowsTerminal(file = windowsTerminalSettings()[0]): {
  file: string
  backup: string
  before: string | null
} {
  if (!file)
    throw new ArcoError(
      "no_terminal_settings",
      `arco can set the font only in Windows Terminal. Set ${ARCO_FONT.family} as your terminal's font in its own settings.`,
    )
  const before = terminalFontFace(file)
  const backup = setTerminalFace(file, ARCO_FONT.family)
  if (before !== ARCO_FONT.family) saveMemo({ before: { ...readMemo().before, file, face: before } })
  return { file, backup, before }
}

/**
 * sets Windows Terminal's default font face (null: none, its own default), keeping a copy of its settings first;
 * returns where the copy is. a settings file with comments is left alone: rewriting it would lose them.
 */
function setTerminalFace(file: string, face: string | null): string {
  const text = readFileSync(file, "utf8")
  let settings: any
  try {
    settings = JSON.parse(text)
  } catch {
    throw new ArcoError(
      "unsupported",
      `${file} has comments, which rewriting it would lose. Set it yourself: profiles → defaults → font → face = "${face ?? "Cascadia Mono"}".`,
    )
  }
  const backup = `${file}.arco-backup`
  writeFileSync(backup, text)
  settings.profiles ??= {}
  if (Array.isArray(settings.profiles)) settings.profiles = { defaults: {}, list: settings.profiles }
  settings.profiles.defaults ??= {}
  const d = settings.profiles.defaults
  const font = { ...(typeof d.font === "object" && d.font ? d.font : {}) }
  if (face) font.face = face
  else delete font.face
  if (Object.keys(font).length) d.font = font
  else delete d.font
  delete d.fontFace
  writeFileSync(file, `${JSON.stringify(settings, null, 4)}\n`)
  return backup
}

/** what to tell someone whose terminal arco can't set: where their terminal keeps its font. */
export function fontHowTo(): string {
  const tp = process.env.TERM_PROGRAM ?? ""
  if (tp === "vscode") return `VS Code: set "terminal.integrated.fontFamily" to "${ARCO_FONT.family}".`
  if (tp === "iTerm.app") return `iTerm2: Settings → Profiles → Text → Font: ${ARCO_FONT.family}.`
  if (tp === "Apple_Terminal") return `Terminal: Settings → Profiles → Text → Font: ${ARCO_FONT.family}.`
  if (tp === "WezTerm") return `WezTerm: config.font = wezterm.font("${ARCO_FONT.family}").`
  if (process.env.KITTY_WINDOW_ID) return `kitty: font_family ${ARCO_FONT.family} in kitty.conf.`
  if (process.env.ALACRITTY_SOCKET || process.env.ALACRITTY_LOG)
    return `Alacritty: [font.normal] family = "${ARCO_FONT.family}".`
  return `Set ${ARCO_FONT.family} as the font in your terminal's settings.`
}

/** the font, for the screens and `arco font`: installed where, and what the terminal uses. */
export function fontStatus() {
  const installed = fontInstalled()
  const term = terminalFont()
  return {
    family: ARCO_FONT.family,
    installed,
    terminal: term?.terminal ?? null,
    terminalFace: term?.face ?? null,
    inUse: term ? term.face === ARCO_FONT.family : null,
    /** arco runs inside Windows Terminal, so a change to its font shows at once. */
    here: Boolean(term && process.env.WT_SESSION),
    /** what arco's font replaced, while it can be put back. */
    before: fontBefore(),
  }
}
