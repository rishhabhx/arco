/**
 * commands run for their output with a time limit: a command that outlives its limit, and leaves
 * a process behind that holds its output open (as an npm shim's child does on Windows), doesn't
 * hold arco up.
 */
import { afterAll, expect, test } from "bun:test"
import path from "node:path"
import os from "node:os"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { capture } from "../src/platform/capture.ts"

const win = process.platform === "win32"
const node = Bun.which("node")
const tmp = mkdtempSync(path.join(os.tmpdir(), "arco-capture-"))
afterAll(() => rmSync(tmp, { recursive: true, force: true }))

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

test.skipIf(!node)("a command's output and exit code come back whole", async () => {
  const r = await capture(
    [node!, "-e", "process.stdout.write('out'); process.stderr.write('err'); process.exitCode = 3"],
    { timeoutMs: 20_000 },
  )
  expect(r).toEqual({ code: 3, out: "out", err: "err", timedOut: false })
})

test.skipIf(!node)(
  "past its limit a command is ended, with what it started, and its output isn't waited on",
  async () => {
    const pidFile = path.join(tmp, "child.pid")
    const script = path.join(tmp, "child.cjs")
    writeFileSync(
      script,
      `require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 60000)\n`,
    )
    // a parent (cmd.exe on Windows, as npm shims are; sh elsewhere) whose child holds the output open.
    const argv = win ? ["cmd.exe", "/d", "/c", "node", script] : ["/bin/sh", "-c", `node "${script}" & wait`]
    const t = Date.now()
    const r = await capture(argv, { timeoutMs: 4000 })
    expect(r.timedOut).toBe(true)
    expect(Date.now() - t).toBeLessThan(15_000)
    expect(existsSync(pidFile)).toBe(true)
    const pid = Number(readFileSync(pidFile, "utf8"))
    // on Windows the whole tree is ended; elsewhere the child is left, but no longer waited on.
    if (win) expect(alive(pid)).toBe(false)
    else if (alive(pid)) process.kill(pid)
  },
  30_000,
)
