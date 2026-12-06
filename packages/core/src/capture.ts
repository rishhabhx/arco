/**
 * Running a command for its output, with a time limit.
 *
 * On Windows an npm shim (cmd.exe) runs the real program as its own child. Killing the shim at the
 * limit leaves that child holding the output open, and a read that waits for the end of the output
 * waits as long as the child lives. So at the limit the whole process tree is ended, and once the
 * command has exited its output is waited on only briefly: what's still open belongs to a process
 * it left behind.
 */
export interface Captured {
  code: number
  out: string
  err: string
  timedOut: boolean
}

/** How long output may stay open after the command exits. */
const AFTER_EXIT_MS = 2000

function collect(stream: ReadableStream<Uint8Array>) {
  const chunks: Uint8Array[] = []
  const reader = stream.getReader()
  const done = (async () => {
    try {
      for (;;) {
        const r = await reader.read()
        if (r.done) return
        chunks.push(r.value)
      }
    } catch {}
  })()
  return {
    done,
    text: () => Buffer.concat(chunks).toString("utf8"),
    cancel: () => void reader.cancel().catch(() => {}),
  }
}

/** Ends a process and, on Windows, every process it started. */
async function endTree(p: Bun.Subprocess) {
  if (process.platform === "win32") {
    try {
      const t = Bun.spawn(["taskkill", "/pid", String(p.pid), "/T", "/F"], {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
        windowsHide: true,
      })
      await Promise.race([t.exited, Bun.sleep(3000)])
    } catch {}
  }
  p.kill()
}

/** Runs argv (already resolved) with stdin closed; throws only if it can't be started. */
export async function capture(
  argv: string[],
  opts: { cwd?: string; env?: Record<string, string | undefined>; timeoutMs: number },
): Promise<Captured> {
  const p = Bun.spawn(argv, {
    cwd: opts.cwd,
    env: opts.env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  })
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    void endTree(p)
  }, opts.timeoutMs)
  const out = collect(p.stdout)
  const err = collect(p.stderr)
  const code = await p.exited
  clearTimeout(timer)
  await Promise.race([Promise.all([out.done, err.done]), Bun.sleep(AFTER_EXIT_MS)])
  out.cancel()
  err.cancel()
  return { code, out: out.text(), err: err.text(), timedOut }
}
