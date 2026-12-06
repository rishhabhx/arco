// A process an agent's record names is taken as running only while it's the same process: alive, on this
// machine, and on Windows started when the record says.
import { expect, test } from "bun:test"
import { pidAlive, pidDomain, sameProcess, windowsStartTime } from "../src/platform/pids.ts"

test("a live process is the same process; an ended one, or one on another machine, isn't", async () => {
  expect(pidAlive(process.pid)).toBe(true)
  expect(sameProcess({ pid: process.pid, pidDomain: pidDomain() })).toBe(true)
  expect(sameProcess({ pid: process.pid, pidDomain: "linux:some-other-machine" })).toBe(false)
  const child = Bun.spawn([process.execPath, "-e", "0"], { stdout: "ignore", stderr: "ignore", windowsHide: true })
  await child.exited
  expect(sameProcess({ pid: child.pid })).toBe(false)
  expect(sameProcess({ pid: 0 })).toBe(false)
})

test.if(process.platform === "win32")("on Windows, an id that came back for another process isn't the same", () => {
  const started = windowsStartTime(process.pid)
  expect(typeof started).toBe("bigint")
  expect(sameProcess({ pid: process.pid, procStart: String(started) })).toBe(true)
  expect(sameProcess({ pid: process.pid, procStart: String((started as bigint) - 10_000_000n) })).toBe(false)
})
