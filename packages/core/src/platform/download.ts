/**
 * a download that gets there on a slow or unsteady connection. what arrives is written to `<file>.part` as it comes;
 * a connection that drops, or sends nothing for a while, is asked again for the rest (an HTTP range), waiting a little
 * longer each time it brings nothing new. what a failed download leaves is kept, so the next one carries on from
 * there. a server that won't send part of a file sends it all again. nothing here knows what the file should be: the
 * caller checks it against its checksum, and removes it when it doesn't match.
 */
import path from "node:path"
import { closeSync, existsSync, mkdirSync, openSync, renameSync, rmSync, statSync, writeSync } from "node:fs"
import { ArcoError } from "../protocol.ts"

export interface DownloadProgress {
  /** bytes in the file so far, from earlier tries too. */
  done: number
  /** the whole file's size, when the server says it. */
  total: number | null
  /** bytes a second lately, once there's enough to tell. */
  rate: number | null
}

export interface DownloadOptions {
  /** what is downloaded, as messages name it ("arco 0.2.4"). */
  what: string
  /** as bytes arrive, about twice a second, and once at the end. */
  progress?: (p: DownloadProgress) => void
  /** a try failed and another follows in `waitMs`. */
  retrying?: (why: string, p: DownloadProgress, waitMs: number) => void
  /** tries in a row that bring nothing new before giving up. */
  tries?: number
  /** how long without a byte before the connection counts as gone. */
  quietMs?: number
  /** waits between tries that brought nothing new; the last repeats. */
  waitsMs?: number[]
}

/** why a request failed, in a few words: the runtime's code or message, without its advice. */
export function netReason(e: any): string {
  const code = String(e?.code ?? e?.cause?.code ?? "")
  if (e?.name === "TimeoutError" || code === "ETIMEDOUT") return "it timed out"
  if (code === "ECONNRESET") return "the connection was reset"
  if (code === "ECONNREFUSED" || code === "ConnectionRefused") return "the connection was refused"
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return "the name didn't resolve (offline?)"
  const message = String(e?.message ?? e)
    .replace(/\s*For more information, pass `verbose: true`.*$/s, "")
    .trim()
  return message || code || "it failed"
}

const MB = 1_000_000
const mb = (n: number) => (n / MB).toFixed(n < 10 * MB ? 1 : 0)

/** "23 of 67 MB · 54 KB/s · about 13 min left", as much of it as is known. */
export function progressText(p: DownloadProgress): string {
  const parts = [p.total ? `${mb(p.done)} of ${mb(p.total)} MB` : `${mb(p.done)} MB`]
  if (p.rate) {
    parts.push(p.rate >= MB ? `${(p.rate / MB).toFixed(1)} MB/s` : `${Math.max(1, Math.round(p.rate / 1000))} KB/s`)
    if (p.total && p.total > p.done) {
      const s = (p.total - p.done) / p.rate
      parts.push(s < 60 ? "under a minute left" : `about ${Math.round(s / 60)} min left`)
    }
  }
  return parts.join(" · ")
}

/** the whole file's size from a response: a range's total, or the body's length when it's the whole file. */
function totalOf(res: Response, from: number): number | null {
  if (res.headers.get("content-encoding")) return null // its length isn't the file's
  const range = /\/(\d+)\s*$/.exec(res.headers.get("content-range") ?? "")
  if (range) return Number(range[1])
  const length = Number(res.headers.get("content-length") ?? NaN)
  return Number.isFinite(length) ? from + length : null
}

/** downloads `url` to `file`, carrying on from what an earlier try left. */
export async function download(url: string, file: string, opts: DownloadOptions): Promise<void> {
  const part = `${file}.part`
  mkdirSync(path.dirname(file), { recursive: true })
  const tries = opts.tries ?? 6
  const quietMs = opts.quietMs ?? 45_000
  const waits = opts.waitsMs ?? [2_000, 5_000, 10_000, 20_000, 30_000]
  let total: number | null = null
  let fruitless = 0
  // a connection that sends a little and drops, forever, stops somewhere.
  for (let attempt = 1; ; attempt++) {
    const had = existsSync(part) ? statSync(part).size : 0
    let done = had
    let got = 0
    let rate: number | null = null
    const ctl = new AbortController()
    let quiet: ReturnType<typeof setTimeout> | undefined
    let wentQuiet = false
    const hush = () => {
      clearTimeout(quiet)
      quiet = setTimeout(() => {
        wentQuiet = true
        ctl.abort()
      }, quietMs)
    }
    let fd: number | null = null
    try {
      hush()
      const res = await fetch(url, {
        redirect: "follow",
        headers: had ? { range: `bytes=${had}-` } : {},
        signal: ctl.signal,
      })
      if (res.status === 416) {
        // nothing after what's here: what's here isn't this file (or is all of it; the checksum would say). start over.
        rmSync(part, { force: true })
        throw new Error("the server had nothing past what was kept")
      }
      if (!res.ok && res.status < 500 && res.status !== 429)
        throw new ArcoError("download_failed", `Downloading ${opts.what}: ${url} answered ${res.status}.`)
      if (!res.ok) throw new Error(`the server answered ${res.status}`)
      const resumed = res.status === 206
      if (!resumed) done = 0
      total = totalOf(res, done) ?? total
      fd = openSync(part, resumed ? "a" : "w")
      const started = Date.now()
      let said = 0
      const reader = res.body!.getReader()
      for (;;) {
        const r = await reader.read()
        if (r.done) break
        hush()
        writeSync(fd, r.value)
        done += r.value.length
        got += r.value.length
        const now = Date.now()
        if (now - started > 2000) rate = (done - (resumed ? had : 0)) / ((now - started) / 1000)
        if (now - said >= 500) {
          said = now
          opts.progress?.({ done, total, rate })
        }
      }
      clearTimeout(quiet)
      closeSync(fd)
      fd = null
      if (total !== null && done < total) throw new Error("the connection closed early")
      rmSync(file, { force: true })
      renameSync(part, file)
      opts.progress?.({ done, total, rate })
      return
    } catch (e: any) {
      clearTimeout(quiet)
      if (fd !== null) closeSync(fd)
      if (e instanceof ArcoError) throw e
      const why = wentQuiet ? `nothing arrived for ${Math.round(quietMs / 1000)} s` : netReason(e)
      // a try that brought something isn't a failure to count: a slow connection that keeps dropping gets there.
      fruitless = got > 0 ? 0 : fruitless + 1
      const p = { done, total, rate }
      if (fruitless >= tries || attempt >= tries * 20) {
        const kept =
          done > 0
            ? ` ${progressText({ done, total, rate: null })} came and is kept: trying again carries on from there.`
            : ""
        throw new ArcoError(
          "download_failed",
          `Couldn't download ${opts.what}: ${why}${fruitless >= tries && tries > 1 ? `, ${tries} times in a row` : ""}.${kept}`,
        )
      }
      const wait = fruitless === 0 ? Math.min(1_000, waits[0]!) : waits[Math.min(fruitless - 1, waits.length - 1)]!
      opts.retrying?.(why, p, wait)
      await Bun.sleep(wait)
    }
  }
}
