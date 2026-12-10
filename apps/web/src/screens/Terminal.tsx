/**
 * a terminal session: its screen, live. with the terminal scope the keyboard types into it; with operate, a line
 * can be sent to an agent (session.send) and the prompt it waits on answered (a few exact keys).
 */
import { FitAddon } from "@xterm/addon-fit"
import { Terminal as XTerm } from "@xterm/xterm"
import "@xterm/xterm/css/xterm.css"
import type { Connection } from "@arco/client"
import type { SessionInfo } from "@arco/core/types"
import { useEffect, useRef, useState } from "react"
import { Button } from "../ui.tsx"

const ANSWERS: { label: string; raw: string }[] = [
  { label: "1", raw: "1" },
  { label: "2", raw: "2" },
  { label: "3", raw: "3" },
  { label: "Enter", raw: "\r" },
  { label: "Esc", raw: "\x1b" },
  { label: "y", raw: "y" },
  { label: "n", raw: "n" },
]

export function Terminal({ conn, session, scopes }: { conn: Connection; session: SessionInfo; scopes: string[] }) {
  const box = useRef<HTMLDivElement>(null)
  const typing = scopes.includes("terminal")
  const operate = scopes.includes("operate")
  const [line, setLine] = useState("")
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const el = box.current
    if (!el) return
    const term = new XTerm({
      fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
      fontSize: 13,
      theme: { background: "#0b0d10" },
      disableStdin: !typing,
      cursorBlink: typing,
      scrollback: 5000,
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(el)
    fit.fit()
    const att = conn.attach(session.id, {
      cols: term.cols,
      rows: term.rows,
      interactive: typing,
      onData: (d) => term.write(d),
    })
    const input = typing ? term.onData((d) => att.write(d)) : null
    const ro = new ResizeObserver(() => {
      fit.fit()
      if (typing) att.resize(term.cols, term.rows)
    })
    ro.observe(el)
    return () => {
      ro.disconnect()
      input?.dispose()
      att.detach()
      term.dispose()
    }
  }, [conn, session.id, typing])

  const sendLine = async () => {
    setError(null)
    try {
      await conn.request("session.send", { id: session.id, text: line, submit: true })
      setLine("")
    } catch (e) {
      setError((e as Error).message)
    }
  }
  const key = (raw: string) =>
    conn.request("session.send", { id: session.id, raw }).catch((e: Error) => setError(e.message))

  const waiting = session.status === "waiting" || session.attention != null
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div ref={box} className="min-h-0 flex-1 px-1 pt-1" />
      {!typing && operate && session.kind !== "shell" && (
        <div className="safe-bottom border-t border-zinc-800 p-2">
          {error && <p className="px-1 pb-1 text-xs text-red-300">{error}</p>}
          {waiting && (
            <div className="mb-2 flex flex-wrap gap-1.5">
              {ANSWERS.map((a) => (
                <Button key={a.label} onClick={() => void key(a.raw)}>
                  {a.label}
                </Button>
              ))}
            </div>
          )}
          <form
            className="flex gap-2"
            onSubmit={(e) => {
              e.preventDefault()
              if (line.trim()) void sendLine()
            }}
          >
            <input
              value={line}
              onChange={(e) => setLine(e.target.value)}
              placeholder="Send the agent a message…"
              className="min-w-0 flex-1 rounded-xl border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm outline-none focus:border-emerald-600"
            />
            <Button type="submit" tone="primary" disabled={!line.trim()}>
              Send
            </Button>
          </form>
        </div>
      )}
    </div>
  )
}
