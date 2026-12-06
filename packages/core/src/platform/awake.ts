/**
 * Keeping the computer from sleeping while agents work. Windows: the daemon's own thread asks the
 * system to stay up (SetThreadExecutionState). macOS and Linux: a helper holds it (caffeinate,
 * systemd-inhibit), and lets go when it is stopped or when the daemon is gone. The screen may
 * still turn off; only sleep is held off.
 */
import type { Subprocess } from "bun"

// ES_CONTINUOUS | ES_SYSTEM_REQUIRED: until changed, from this thread. ES_CONTINUOUS alone clears it.
const ES_CONTINUOUS = 0x80000000
const ES_SYSTEM_REQUIRED = 0x00000001

export interface AwakeHold {
  /** How the computer is held awake. */
  how: string
  release(): void
}

/** The helper that holds sleep off until it's stopped or the daemon (pid) is gone; null where there is none. */
export function holderCommand(platform: NodeJS.Platform, pid: number, has: (bin: string) => boolean): string[] | null {
  if (platform === "darwin") return ["caffeinate", "-i", "-w", String(pid)]
  if (platform === "linux" && has("systemd-inhibit")) {
    return [
      "systemd-inhibit",
      "--what=sleep",
      "--who=arco",
      "--why=Agents are working",
      "--mode=block",
      "tail",
      `--pid=${pid}`,
      "-f",
      "/dev/null",
    ]
  }
  return null
}

/** Hold the computer awake; null when this platform offers no way (or it failed: `onError` says why). */
export function holdAwake(opts: {
  has: (bin: string) => boolean
  onError: (message: string) => void
}): AwakeHold | null {
  if (process.platform === "win32") {
    try {
      const k = windowsKernel()
      k.SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED)
      return { how: "SetThreadExecutionState", release: () => void k.SetThreadExecutionState(ES_CONTINUOUS) }
    } catch (e) {
      opts.onError(`SetThreadExecutionState: ${(e as Error).message}`)
      return null
    }
  }
  const argv = holderCommand(process.platform, process.pid, opts.has)
  if (!argv) return null
  let child: Subprocess
  try {
    child = Bun.spawn(argv, { stdin: "ignore", stdout: "ignore", stderr: "pipe", windowsHide: true })
  } catch (e) {
    opts.onError(`${argv[0]}: ${(e as Error).message}`)
    return null
  }
  let released = false
  void child.exited.then(async (code) => {
    if (released) return
    const err = child.stderr instanceof ReadableStream ? (await new Response(child.stderr).text()).trim() : ""
    opts.onError(`${argv[0]} exited ${code}${err ? `: ${err.slice(0, 200)}` : ""}`)
  })
  return {
    how: argv[0]!,
    release: () => {
      released = true
      child.kill()
    },
  }
}

let kernel: { SetThreadExecutionState: (flags: number) => number } | null = null

function windowsKernel() {
  if (kernel) return kernel
  const { dlopen, FFIType } = require("bun:ffi") as typeof import("bun:ffi")
  const lib = dlopen("kernel32.dll", { SetThreadExecutionState: { args: [FFIType.u32], returns: FFIType.u32 } })
  kernel = { SetThreadExecutionState: (flags: number) => Number(lib.symbols.SetThreadExecutionState(flags >>> 0)) }
  return kernel
}
