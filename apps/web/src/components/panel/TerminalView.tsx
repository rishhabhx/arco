/**
 * a session's terminal (xterm): its screen, then live output. with the terminal scope the keyboard types into it;
 * without, it's watched. follows the app's theme.
 */
import "@xterm/xterm/css/xterm.css"
import type { Connection } from "@arco/client"
import { FitAddon } from "@xterm/addon-fit"
import { Terminal as XTerm } from "@xterm/xterm"
import { useEffect, useRef } from "react"
import { useTheme } from "../../lib/theme.ts"

function themeNow() {
  const dark = document.documentElement.classList.contains("dark")
  return dark
    ? { background: "#141416", foreground: "#e6e6ea", cursor: "#e6e6ea", selectionBackground: "#3b4a7a" }
    : {
        background: "#ffffff",
        foreground: "#1d1d22",
        cursor: "#1d1d22",
        selectionBackground: "#c9d4f5",
        black: "#1d1d22",
        brightBlack: "#6b6b75",
        white: "#d4d4d8",
        brightWhite: "#ffffff",
        yellow: "#a16207",
        brightYellow: "#b45309",
      }
}

export default function TerminalView({
  conn,
  sessionId,
  typing,
  className,
}: {
  conn: Connection
  sessionId: string
  typing: boolean
  className?: string
}) {
  const box = useRef<HTMLDivElement>(null)
  const term = useRef<XTerm | null>(null)
  const theme = useTheme()

  useEffect(() => {
    const el = box.current
    if (!el) return
    const t = new XTerm({
      fontFamily: 'ui-monospace, "SF Mono", "Cascadia Code", Menlo, Consolas, monospace',
      fontSize: 12.5,
      lineHeight: 1.15,
      theme: themeNow(),
      disableStdin: !typing,
      cursorBlink: typing,
      scrollback: 5000,
      allowProposedApi: false,
    })
    term.current = t
    const fit = new FitAddon()
    t.loadAddon(fit)
    t.open(el)
    try {
      fit.fit()
    } catch {}
    const att = conn.attach(sessionId, { cols: t.cols, rows: t.rows, interactive: typing, onData: (d) => t.write(d) })
    const input = typing ? t.onData((d) => att.write(d)) : null
    const ro = new ResizeObserver(() => {
      try {
        fit.fit()
      } catch {}
      if (typing) att.resize(t.cols, t.rows)
    })
    ro.observe(el)
    return () => {
      ro.disconnect()
      input?.dispose()
      att.detach()
      t.dispose()
      term.current = null
    }
  }, [conn, sessionId, typing])

  // biome-ignore lint/correctness/useExhaustiveDependencies: the theme class changes with it
  useEffect(() => {
    if (term.current) term.current.options.theme = themeNow()
  }, [theme])

  return <div ref={box} className={className ?? "h-full min-h-0 bg-card p-1.5"} />
}
