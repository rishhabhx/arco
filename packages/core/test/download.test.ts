/**
 * downloads on a connection that lets them down: one dropped part way is asked for the rest, one that goes quiet is
 * dropped and asked again, what a failed one brought is kept for the next, and a server that won't send part of a
 * file sends it all again. the server here closes its connections the way a real one does, mid-body.
 */
import { afterAll, beforeEach, expect, test } from "bun:test"
import path from "node:path"
import os from "node:os"
import http from "node:http"
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { download, netReason, progressText } from "../src/platform/download.ts"

const tmp = mkdtempSync(path.join(os.tmpdir(), "arco-download-"))
const payload = Buffer.from(Array.from({ length: 300_000 }, (_, i) => (i * 7) % 251))
const HALF = 100_000

type Mode = "ok" | "drop" | "stall" | "dead" | "whole"
let modes: Mode[] = []
let ranges: (number | null)[] = []
const server = http.createServer((req, res) => {
  const m = /^bytes=(\d+)-$/.exec(String(req.headers.range ?? ""))
  const from = m ? Number(m[1]) : null
  ranges.push(from)
  const mode = modes.shift() ?? "ok"
  if (mode === "dead") {
    res.writeHead(503).end()
    return
  }
  const start = mode === "whole" || from === null ? 0 : from
  const body = payload.subarray(start)
  res.writeHead(start ? 206 : 200, {
    "content-length": String(body.length),
    ...(start ? { "content-range": `bytes ${start}-${payload.length - 1}/${payload.length}` } : {}),
  })
  if (mode === "ok" || mode === "whole") return res.end(body)
  res.write(body.subarray(0, HALF))
  // drop: the connection goes, mid-body. stall: it stays open with nothing more.
  if (mode === "drop") setTimeout(() => res.socket?.destroy(), 50)
})
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/pkg.tgz`
const fast = { quietMs: 400, waitsMs: [10] }

afterAll(() => {
  server.closeAllConnections()
  server.close()
  rmSync(tmp, { recursive: true, force: true })
})
beforeEach(() => {
  modes = []
  ranges = []
})

const fileFor = (name: string) => {
  const f = path.join(tmp, name)
  rmSync(f, { force: true })
  rmSync(`${f}.part`, { force: true })
  return f
}

test("a connection dropped part way is asked for the rest, and the file comes whole", async () => {
  const file = fileFor("drop.tgz")
  modes = ["drop", "ok"]
  const said: string[] = []
  await download(url, file, { what: "arco 9.9.9", ...fast, retrying: (why, p) => said.push(`${why} ${p.done}`) })
  expect(readFileSync(file).equals(payload)).toBe(true)
  expect(existsSync(`${file}.part`)).toBe(false)
  expect(ranges[0]).toBeNull()
  expect(ranges[1]).toBeGreaterThan(0)
  expect(said.length).toBe(1)
})

test("a connection that goes quiet is dropped and asked again", async () => {
  const file = fileFor("stall.tgz")
  modes = ["stall", "ok"]
  const said: string[] = []
  await download(url, file, { what: "arco 9.9.9", ...fast, retrying: (why) => said.push(why) })
  expect(readFileSync(file).equals(payload)).toBe(true)
  expect(said[0]).toContain("nothing arrived")
  expect(ranges[1]).toBeGreaterThan(0)
})

test("what a failed download brought is kept, and the next carries on from there", async () => {
  const file = fileFor("kept.tgz")
  modes = ["drop", "dead", "dead"]
  const failed = await download(url, file, { what: "arco 9.9.9", ...fast, tries: 2 }).catch((e) => e)
  expect(failed?.reason).toBe("download_failed")
  expect(failed?.message).toContain("is kept")
  expect(failed?.message).not.toContain("verbose")
  const kept = statSync(`${file}.part`).size
  expect(kept).toBeGreaterThan(0)
  ranges = []
  await download(url, file, { what: "arco 9.9.9", ...fast })
  expect(ranges).toEqual([kept])
  expect(readFileSync(file).equals(payload)).toBe(true)
})

test("a server that won't send part of a file sends it all again", async () => {
  const file = fileFor("whole.tgz")
  writeFileSync(`${file}.part`, Buffer.alloc(5000, 1))
  modes = ["whole"]
  await download(url, file, { what: "arco 9.9.9", ...fast })
  expect(ranges).toEqual([5000])
  expect(readFileSync(file).equals(payload)).toBe(true)
})

test("a refusal isn't tried again", async () => {
  const file = fileFor("missing.tgz")
  const missing = url.replace("pkg.tgz", "missing")
  const nope = http.createServer((_q, r) => r.writeHead(404).end())
  await new Promise<void>((r) => nope.listen(0, "127.0.0.1", r))
  try {
    const port = (nope.address() as { port: number }).port
    const e = await download(missing.replace(/:\d+\//, `:${port}/`), file, { what: "x", ...fast }).catch((x) => x)
    expect(e?.reason).toBe("download_failed")
    expect(e?.message).toContain("404")
  } finally {
    nope.close()
  }
})

test("why a request failed, and how far a download is, in a few words", () => {
  const reset = Object.assign(
    new Error(
      "The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()",
    ),
    { code: "ECONNRESET" },
  )
  expect(netReason(reset)).toBe("the connection was reset")
  expect(
    netReason(new Error("oops. For more information, pass `verbose: true` in the second argument to fetch()")),
  ).toBe("oops.")
  expect(progressText({ done: 23_400_000, total: 66_780_027, rate: 54_000 })).toBe(
    "23 of 67 MB · 54 KB/s · about 13 min left",
  )
  expect(progressText({ done: 2_500_000, total: null, rate: null })).toBe("2.5 MB")
})
