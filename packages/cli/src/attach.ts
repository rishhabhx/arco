/**
 * `arco attach <id>`: connect this terminal to a running session.
 *
 * Several terminals can attach to one session at once; they mirror the same PTY. The PTY takes the
 * size of whichever attached terminal typed most recently. Ctrl+] detaches (the agent keeps running).
 *
 * The daemon answers the agent's terminal queries itself, so this terminal's answers to the same
 * queries are not passed on (the agent would read a second answer as typing). The colours this
 * terminal reports are handed to the daemon, which answers colour queries with them.
 */
import {
  ArcoClient,
  ArcoError,
  onDaemonGone,
  reconnectDaemon,
  ReplyFilter,
  type Attachment,
  type DaemonGone,
  type SessionInfo,
} from "@arco/core"

const RESET =
  "\x1b[0m" + // attributes
  "\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1015l" + // mouse tracking
  "\x1b[?2004l" + // bracketed paste
  "\x1b[?1004l" + // focus events
  "\x1b[<u" + // kitty keyboard protocol: pop
  "\x1b[?9001l" + // Windows' win32-input-mode, which a session's console may have asked for
  "\x1b[?25h" + // cursor visible
  "\x1b[?1049l" // leave the alternate screen we entered

/**
 * Where Ctrl+] is in a chunk of input, or null. It comes as a raw byte; as the kitty keyboard
 * protocol encodes it when an agent turned that on; or, on Windows, as a key record once a
 * session's console asked the terminal for win32-input-mode (a console does as it starts), with
 * Ctrl's own press just before it. Keys typed in quick succession can arrive in one chunk, so it's
 * looked for anywhere in it. `keep`: how much of what came before goes on to the agent (not a
 * modifier's press that belongs to the detach key).
 */
function detachKey(buf: Uint8Array): { at: number; keep: number } | null {
  const s = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength).toString("latin1")
  const found = [s.indexOf("\x1d"), s.search(/\x1b\[93;5(:1)?u/), s.search(/\x1b\[\d+;\d+;29;1;\d+;\d+_/)].filter(
    (i) => i >= 0,
  )
  if (!found.length) return null
  const at = Math.min(...found)
  const modifiers = /(?:\x1b\[(?:16|17|18);\d+;\d+;1;\d+;\d+_)+$/.exec(s.slice(0, at))
  return { at, keep: modifiers ? modifiers.index : at }
}

export async function attach(id: string, opts: { view?: boolean } = {}): Promise<number> {
  const stdin = process.stdin
  const stdout = process.stdout
  let client = await ArcoClient.connect({ client: "attach" })
  let session: SessionInfo = await client.request("session.get", { id })
  if (session.kind === "external") {
    client.close()
    const where = session.meta.where ? ` (running in ${session.meta.where})` : ""
    throw new ArcoError(
      "external_session",
      `arco didn't start ${session.id}${where}, so it can't attach to its terminal.`,
      `arco adopt ${session.id}`,
    )
  }
  if (!stdin.isTTY || !stdout.isTTY) {
    client.close()
    process.stderr.write("arco attach needs an interactive terminal.\n")
    return 2
  }
  const title = `arco · ${session.title}`
  stdout.write(`\x1b]0;${title}\x07\x1b[?1049h\x1b[H\x1b[2J`)

  let done: (code: number) => void = () => {}
  const finished = new Promise<number>((r) => (done = r))
  let cleaned = false
  const cleanup = (message?: string, code = 0) => {
    if (cleaned) return
    cleaned = true
    try {
      stdin.setRawMode(false)
    } catch {}
    stdin.pause()
    stdout.write(RESET)
    if (message) process.stderr.write(message + "\n")
    client.close()
    done(code)
  }

  const replies = new ReplyFilter()
  // Null while the daemon restarts: typing then goes nowhere.
  let att: Attachment | null = null

  const attachTo = async (c: ArcoClient) => {
    client = c
    const a = await c.attach(session.id, {
      cols: stdout.columns,
      rows: stdout.rows,
      interactive: !opts.view,
      claim: !opts.view,
      onData: (d) => {
        replies.noteOutput(d)
        stdout.write(d)
      },
    })
    att = a
    session = a.session
    c.on("session.exit", (e: { channel: number; code: number | null; daemonStopping?: boolean }) => {
      // Ended by the daemon stopping: whether it goes on is for the next daemon to say.
      if (e.channel !== a.channel || e.daemonStopping) return
      setTimeout(() => cleanup(`Session ${session.id} ended${e.code === null ? "" : ` (exit ${e.code})`}.`), 400)
    })
    onDaemonGone(c, (why) => void comeBack(why))
  }

  /** The daemon went away. After a restart the session continues in the new one: attach to it there. */
  const comeBack = async (why: DaemonGone) => {
    att = null
    if (cleaned) return
    if (why === "stopped")
      return cleanup(
        `The arco daemon was stopped. ${session.id} continues when it starts again: arco attach ${session.id}`,
      )
    stdout.write(
      `\r\n\x1b[0m\x1b[2m[arco] ${why === "restart" ? "the arco daemon is restarting" : "lost the arco daemon"}; reconnecting…\x1b[0m\r\n`,
    )
    const c = await reconnectDaemon("attach", why === "restart" ? 30_000 : 10_000)
    if (cleaned) return c?.close()
    if (!c) {
      return cleanup(
        why === "restart"
          ? "The arco daemon didn't come back after restarting."
          : `Lost connection to the arco daemon. Any arco command starts it again, and ${session.id} continues: arco attach ${session.id}`,
        1,
      )
    }
    client = c
    const now: SessionInfo | null = await c.request("session.get", { id: session.id }).catch(() => null)
    if (!now) return cleanup(`Session ${session.id} is gone.`, 1)
    if (["detached", "exited", "failed", "stopped"].includes(now.status)) {
      const why = typeof now.meta.notContinued === "string" ? ` (${now.meta.notContinued})` : ""
      return cleanup(`Session ${now.id} didn't continue after the restart${why}. Resume it: arco resume ${now.id}`)
    }
    await attachTo(c).catch((e) => cleanup(`Couldn't attach to ${session.id} again: ${(e as Error).message}`, 1))
  }

  await attachTo(client)

  stdin.setRawMode(true)
  stdin.resume()
  const forward = (buf: Uint8Array) => {
    if (opts.view || !att || !buf.length) return
    if (!att.answersQueries) return att.write(buf)
    const { data, colors } = replies.filter(buf)
    if (colors) void client.request("colors.set", colors).catch(() => {})
    if (data.length) att.write(data)
  }
  stdin.on("data", (chunk: Buffer) => {
    const buf = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
    const key = detachKey(buf)
    if (!key) return forward(buf)
    // What was typed before it still goes to the agent.
    forward(buf.subarray(0, key.keep))
    const leave = () =>
      cleanup(`Detached from ${session.id} (${session.title}). It keeps running: arco attach ${session.id}`)
    if (att) void att.detach().finally(leave)
    else leave()
  })
  stdout.on("resize", () => att?.resize(stdout.columns, stdout.rows))

  return finished
}
