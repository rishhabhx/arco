/**
 * open a session in a new terminal window or tab.
 *
 * the new terminal runs `arco attach <id>`, which connects to the daemon's existing PTY. if the
 * agent is already running (in the dashboard or another terminal), this is another live view of
 * the same process, not a new agent. open as many as you like; they all mirror one session.
 */
import { spawn } from "node:child_process"
import { selfCommand } from "./paths.ts"
import { loadUserConfig } from "./config.ts"

export interface OpenResult {
  terminal: string
  argv: string[]
}

function quoteForAppleScript(s: string) {
  return s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')
}

function posixJoin(argv: string[]) {
  return argv.map((a) => (/^[A-Za-z0-9_\-./=:@]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)).join(" ")
}

function launch(argv: string[]) {
  const [cmd, ...args] = argv
  const child = spawn(cmd!, args, { detached: true, stdio: "ignore", windowsHide: false })
  child.on("error", () => {})
  child.unref()
}

export function terminalCommand(sessionId: string, title: string, cwd: string): OpenResult {
  const attach = [...selfCommand(), "attach", sessionId]
  const cfg = loadUserConfig().terminal

  if (cfg.command?.length) {
    const argv = cfg.command.flatMap((part) =>
      part === "{cmd}" ? attach : [part.replace("{title}", title).replace("{cwd}", cwd)],
    )
    return { terminal: "custom", argv }
  }

  if (process.env.TMUX)
    return { terminal: "tmux", argv: ["tmux", "new-window", "-n", title, "-c", cwd, posixJoin(attach)] }

  if (process.platform === "win32") {
    if (Bun.which("wt")) {
      // `;` separates Windows Terminal subcommands, so escape it inside arguments.
      const esc = (s: string) => s.replace(/;/g, "\\;")
      const target = cfg.windowsTarget === "window" ? ["-w", "new"] : ["-w", "0"]
      return {
        terminal: "windows-terminal",
        argv: ["wt", ...target, "new-tab", "--title", esc(title), "-d", cwd, ...attach.map(esc)],
      }
    }
    return { terminal: "conhost", argv: ["cmd.exe", "/c", "start", JSON.stringify(title), "/D", cwd, ...attach] }
  }

  if (process.platform === "darwin") {
    const prog = process.env.TERM_PROGRAM ?? ""
    const shellCmd = `cd ${posixJoin([cwd])} && ${posixJoin(attach)}`
    if (/ghostty/i.test(prog))
      return { terminal: "ghostty", argv: ["open", "-na", "Ghostty", "--args", "-e", ...attach] }
    if (/wezterm/i.test(prog))
      return { terminal: "wezterm", argv: ["wezterm", "cli", "spawn", "--new-window", "--cwd", cwd, "--", ...attach] }
    if (/kitty/i.test(prog) || process.env.KITTY_WINDOW_ID)
      return { terminal: "kitty", argv: ["kitty", "@", "launch", "--type=os-window", "--cwd", cwd, ...attach] }
    if (/iterm/i.test(prog)) {
      const script = `tell application "iTerm" to create window with default profile command "${quoteForAppleScript(shellCmd)}"`
      return { terminal: "iterm", argv: ["osascript", "-e", script] }
    }
    const script = `tell application "Terminal" to do script "${quoteForAppleScript(shellCmd)}"\ntell application "Terminal" to activate`
    return { terminal: "terminal.app", argv: ["osascript", "-e", script] }
  }

  // Linux and other unix
  const candidates: [string, (a: string[]) => string[]][] = [
    [process.env.TERMINAL ?? "", (a) => [process.env.TERMINAL!, "-e", ...a]],
    ["ghostty", (a) => ["ghostty", "-e", ...a]],
    ["wezterm", (a) => ["wezterm", "start", "--cwd", cwd, "--", ...a]],
    ["kitty", (a) => ["kitty", "--directory", cwd, ...a]],
    ["alacritty", (a) => ["alacritty", "--working-directory", cwd, "-e", ...a]],
    ["foot", (a) => ["foot", "-D", cwd, ...a]],
    ["gnome-terminal", (a) => ["gnome-terminal", `--working-directory=${cwd}`, "--", ...a]],
    ["konsole", (a) => ["konsole", "--workdir", cwd, "-e", ...a]],
    ["x-terminal-emulator", (a) => ["x-terminal-emulator", "-e", ...a]],
    ["xterm", (a) => ["xterm", "-e", ...a]],
  ]
  for (const [bin, build] of candidates) if (bin && Bun.which(bin)) return { terminal: bin, argv: build(attach) }
  throw new Error(
    'No terminal emulator found. Set terminal.command in ~/.arco/config.toml, e.g. command = ["kitty", "{cmd}"].',
  )
}

export function openInTerminal(sessionId: string, title: string, cwd: string): OpenResult {
  const r = terminalCommand(sessionId, `arco · ${title}`.slice(0, 60), cwd)
  launch(r.argv)
  return r
}
