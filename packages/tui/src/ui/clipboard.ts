/**
 * copying what's selected on screen (drag over any text, or an agent's terminal): to the system clipboard, through
 * the program the system has for it (clip, pbcopy, wl-copy, xclip or xsel), and through the terminal itself (OSC 52),
 * which reaches the clipboard of the machine in front of you over ssh too.
 */
import { writeFileSync } from "node:fs"
import type { Renderer } from "./terminal.ts"

interface ClipboardCommand {
  argv: string[]
  encode: (text: string) => Uint8Array
}

const utf8 = (t: string) => new TextEncoder().encode(t)

/** the system's own clipboard program, or null when there is none. */
export function clipboardCommand(platform = process.platform, which = Bun.which): ClipboardCommand | null {
  // clip reads its input as the console's code page unless it sees UTF-16 (a byte order mark would be copied too).
  if (platform === "win32") return { argv: ["clip"], encode: (t) => Buffer.from(t, "utf16le") }
  if (platform === "darwin") return { argv: ["pbcopy"], encode: utf8 }
  if (which("wl-copy")) return { argv: ["wl-copy"], encode: utf8 }
  if (which("xclip")) return { argv: ["xclip", "-selection", "clipboard"], encode: utf8 }
  if (which("xsel")) return { argv: ["xsel", "--clipboard", "--input"], encode: utf8 }
  return null
}

/** copies text to the clipboard; true when either way took it. */
export async function copyText(renderer: Renderer, text: string): Promise<boolean> {
  // tests read what was copied from a file, and leave the machine's clipboard alone.
  if (process.env.ARCO_CLIPBOARD_FILE) {
    writeFileSync(process.env.ARCO_CLIPBOARD_FILE, text)
    return true
  }
  let ok = false
  try {
    ok = renderer.copyToClipboardOSC52(text)
  } catch {}
  const cmd = clipboardCommand()
  if (cmd) {
    try {
      const p = Bun.spawn(cmd.argv, { stdin: "pipe", stdout: "ignore", stderr: "ignore", windowsHide: true })
      p.stdin.write(cmd.encode(text))
      await p.stdin.end()
      ok = (await p.exited) === 0 || ok
    } catch {}
  }
  return ok
}

/** what's selected on screen now, or "". */
export function selectedText(renderer: Renderer): string {
  try {
    return renderer.getSelection()?.getSelectedText() ?? ""
  } catch {
    return ""
  }
}
