/**
 * whether a process id still names the process an agent's record says it does. records name processes by id
 * (Claude Code's `sessions/<pid>.json`), and an id comes back for another process once its own has ended (on
 * Windows quickly), so a running process is checked to have started when the record says.
 */
import os from "node:os"
import { dlopen, FFIType as T, ptr } from "bun:ffi"

export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    // it exists, under another user.
    return (e as NodeJS.ErrnoException).code === "EPERM"
  }
}

/** this machine, as agents write it beside a process id: `win32:laptop-1`. */
export function pidDomain(): string {
  return `${process.platform}:${os.hostname().toLowerCase()}`
}

const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000

type Kernel32 = ReturnType<typeof bindKernel32>
let k32: Kernel32 | null | undefined

function bindKernel32() {
  return dlopen("kernel32.dll", {
    OpenProcess: { args: [T.u32, T.i32, T.u32], returns: T.u64 },
    GetProcessTimes: { args: [T.u64, T.ptr, T.ptr, T.ptr, T.ptr], returns: T.i32 },
    CloseHandle: { args: [T.u64], returns: T.i32 },
  }).symbols
}

/**
 * when a Windows process started, as a FILETIME (100 ns units since 1601): null when the process can't be
 * opened (it's gone, or not the user's), undefined when this can't be asked at all (not Windows).
 */
export function windowsStartTime(pid: number): bigint | null | undefined {
  if (process.platform !== "win32") return undefined
  if (k32 === undefined) {
    try {
      k32 = bindKernel32()
    } catch {
      k32 = null
    }
  }
  if (!k32) return undefined
  const h = k32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid)
  if (!h) return null
  try {
    // creation, exit, kernel and user times: four FILETIMEs.
    const times = new BigUint64Array(4)
    if (!k32.GetProcessTimes(h, ptr(times), ptr(times, 8), ptr(times, 16), ptr(times, 24))) return null
    return times[0]!
  } finally {
    k32.CloseHandle(h)
  }
}

/**
 * the process an agent recorded is still running: its id is alive, on this machine, and on Windows it started
 * when the record says (`procStart`, a FILETIME). elsewhere the id alone is taken.
 */
export function sameProcess(p: { pid: number; pidDomain?: unknown; procStart?: unknown }): boolean {
  if (typeof p.pidDomain === "string" && p.pidDomain.toLowerCase() !== pidDomain()) return false
  if (!pidAlive(p.pid)) return false
  if (p.procStart === undefined || p.procStart === null) return true
  const started = windowsStartTime(p.pid)
  if (started === undefined) return true
  return started !== null && String(started) === String(p.procStart)
}
