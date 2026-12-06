/**
 * Windows sessions on Microsoft's ConPTY: conpty.dll and OpenConsole.exe, the console host that
 * Windows Terminal and VS Code ship, driven through FFI.
 *
 * Bun's PTY uses the console host built into Windows. that one redraws the agent's output from its
 * own buffer, answers some terminal queries itself and silently drops others (the colour queries
 * OSC 10/11 among them), and drops OSC replies written to the agent's input. this console host
 * passes output, queries and replies through, so the daemon can act as the session's terminal.
 * when its files are missing or don't load, sessions run on Bun's PTY instead (see pty.ts).
 *
 * the pipes are named pipes the daemon connects to with node:net, so reading and writing them is
 * asynchronous like any socket. the agent starts only once both are connected.
 */
import { dlopen, FFIType as T, ptr, read } from "bun:ffi"
import net from "node:net"
import path from "node:path"
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs"
import { paths } from "../platform/paths.ts"

export const CONPTY_VERSION = "1.25.261109001"
/** SHA-256 of the NuGet package the files come from; scripts/fetch-conpty.ts checks it. */
export const CONPTY_SHA256 = "3d77f535df848e44225c2a8912ac844fecb23f3057732b639f3034b587496f09"
export const CONPTY_ARCHES = ["x64", "arm64"] as const
const FILES = ["conpty.dll", "OpenConsole.exe"] as const

const STILL_ACTIVE = 259
const WAIT_OBJECT_0 = 0
const PIPE_ACCESS_DUPLEX = 0x3
const FILE_FLAG_FIRST_PIPE_INSTANCE = 0x80000
const PIPE_REJECT_REMOTE_CLIENTS = 0x8
const EXTENDED_STARTUPINFO_PRESENT = 0x80000
const CREATE_UNICODE_ENVIRONMENT = 0x400
const STARTF_USESTDHANDLES = 0x100
const PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE = 0x20016n
const PSEUDOCONSOLE_INHERIT_CURSOR = 0x1

function kernel32() {
  return dlopen("kernel32.dll", {
    CreateNamedPipeW: { args: [T.ptr, T.u32, T.u32, T.u32, T.u32, T.u32, T.u32, T.ptr], returns: T.u64 },
    InitializeProcThreadAttributeList: { args: [T.ptr, T.u32, T.u32, T.ptr], returns: T.i32 },
    UpdateProcThreadAttribute: { args: [T.ptr, T.u32, T.u64, T.u64, T.u64, T.ptr, T.ptr], returns: T.i32 },
    DeleteProcThreadAttributeList: { args: [T.ptr], returns: T.void },
    CreateProcessW: { args: [T.ptr, T.ptr, T.ptr, T.ptr, T.i32, T.u32, T.ptr, T.ptr, T.ptr, T.ptr], returns: T.i32 },
    WaitForSingleObject: { args: [T.u64, T.u32], returns: T.u32 },
    GetExitCodeProcess: { args: [T.u64, T.ptr], returns: T.i32 },
    TerminateProcess: { args: [T.u64, T.u32], returns: T.i32 },
    CloseHandle: { args: [T.u64], returns: T.i32 },
    GetLastError: { args: [], returns: T.u32 },
  }).symbols
}

function conptyLib(dll: string) {
  return dlopen(dll, {
    ConptyCreatePseudoConsole: { args: [T.u32, T.u64, T.u64, T.u32, T.ptr], returns: T.i32 },
    ConptyResizePseudoConsole: { args: [T.u64, T.u32], returns: T.i32 },
    ConptyReleasePseudoConsole: { args: [T.u64], returns: T.i32 },
    ConptyClosePseudoConsole: { args: [T.u64], returns: T.void },
  }).symbols
}

type Libs = { k32: ReturnType<typeof kernel32>; conpty: ReturnType<typeof conptyLib>; dir: string }
let loaded: Libs | null | undefined
let unavailable = ""
let broken = ""

/** the folder with conpty.dll and OpenConsole.exe, or null with the reason in `unavailable`. */
function filesDir(): string | null {
  const arch = process.arch
  if (!(CONPTY_ARCHES as readonly string[]).includes(arch)) {
    unavailable = `no Microsoft ConPTY build for ${arch}`
    return null
  }
  if (!Bun.isStandaloneExecutable) {
    const dir = path.resolve(import.meta.dir, "../../../../vendor/conpty", CONPTY_VERSION, arch)
    if (FILES.every((f) => existsSync(path.join(dir, f)))) return dir
    unavailable = "Microsoft ConPTY isn't fetched (bun run fetch-conpty)"
    return null
  }
  // the executable carries the files; Windows can only load and run them from a real folder.
  const embedded = findEmbedded(arch)
  if (!embedded) {
    unavailable = "this build doesn't include Microsoft ConPTY"
    return null
  }
  const dir = path.join(paths.home, "conpty", CONPTY_VERSION, arch)
  mkdirSync(dir, { recursive: true })
  for (const f of FILES) {
    const target = path.join(dir, f)
    const bytes = readFileSync(path.join(embedded, f))
    if (existsSync(target) && statSync(target).size === bytes.length) continue
    const tmp = `${target}.${process.pid}.tmp`
    writeFileSync(tmp, bytes)
    renameSync(tmp, target)
  }
  return dir
}

/** where the build embedded the files: compile.assets keeps the folder under its own name (<arch>). */
function findEmbedded(arch: string): string | null {
  const names = new Set((Bun.embeddedFiles as (Blob & { name: string })[]).map((f) => f.name.replace(/\\/g, "/")))
  return FILES.every((f) => names.has(`${arch}/${f}`)) ? path.join(import.meta.dir, arch) : null
}

function libs(): Libs | null {
  if (loaded !== undefined) return loaded
  loaded = null
  if (process.platform !== "win32") {
    unavailable = "not Windows"
    return null
  }
  try {
    const dir = filesDir()
    if (dir) loaded = { k32: kernel32(), conpty: conptyLib(path.join(dir, "conpty.dll")), dir }
  } catch (e) {
    unavailable = `Microsoft ConPTY didn't load: ${(e as Error).message}`
  }
  return loaded
}

/** whether sessions run on Microsoft's ConPTY, and if not, why. */
export function conptyStatus(): { available: boolean; detail: string } {
  const l = libs()
  if (l && !broken) return { available: true, detail: `Microsoft ConPTY ${CONPTY_VERSION} (${l.dir})` }
  return { available: false, detail: broken || unavailable }
}

/**
 * ConPTY itself failed (not the program it was asked to run): later sessions use Bun's console.
 * sessions already on ConPTY keep running on it.
 */
export function conptyFailed(reason: string) {
  broken = `Microsoft ConPTY failed: ${reason}`
}

/** whether a start() failure was the program not starting, which no other console would fix. */
export const isLaunchError = (e: unknown) => Boolean((e as { launch?: boolean })?.launch)

const utf16z = (s: string) => Buffer.from(s + "\0", "utf16le")
const coord = (cols: number, rows: number) => ((rows & 0xffff) << 16) | (cols & 0xffff)

/** one argument as the Microsoft C runtime parses it back (the quoting libuv and Bun use). */
export function quoteArg(arg: string): string {
  if (arg === "") return '""'
  if (!/[\s"]/.test(arg)) return arg
  let out = '"'
  let backslashes = 0
  for (const ch of arg) {
    if (ch === "\\") {
      backslashes++
      continue
    }
    out += ch === '"' ? "\\".repeat(backslashes * 2 + 1) + '"' : "\\".repeat(backslashes) + ch
    backslashes = 0
  }
  return out + "\\".repeat(backslashes * 2) + '"'
}

/** a Unicode environment block: NAME=value pairs sorted by name, case-insensitively, one per name. */
export function environmentBlock(env: Record<string, string>): Buffer {
  const byName = new Map<string, [string, string]>()
  for (const [k, v] of Object.entries(env)) {
    if (!k || k.includes("\0") || v.includes("\0") || k.slice(1).includes("=")) continue
    byName.set(k.toUpperCase(), [k, v])
  }
  const names = [...byName.keys()].sort()
  return Buffer.from(names.map((n) => byName.get(n)!.join("=")).join("\0") + "\0\0", "utf16le")
}

export interface ConptyOptions {
  argv: string[]
  cwd: string
  env: Record<string, string>
  cols: number
  rows: number
  onData: (data: Uint8Array) => void
  onExit: (code: number) => void
}

let pipeSeq = 0

/** a process on its own pseudoconsole. `start()` resolves with its pid once it runs. */
export class ConptyProcess {
  pid = 0
  private hpc = 0n
  private hProcess = 0n
  private hThread = 0n
  private input: net.Socket | null = null
  private output: net.Socket | null = null
  private outputEnded = false
  private exitTimer: ReturnType<typeof setInterval> | null = null
  private finished = false

  constructor(private opts: ConptyOptions) {}

  async start(): Promise<number> {
    const l = libs()
    if (!l) throw new Error(unavailable)
    const { k32, conpty } = l
    const name = `\\\\.\\pipe\\arco-conpty-${process.pid}-${++pipeSeq}-${Math.random().toString(36).slice(2, 8)}`
    const pipe = (suffix: string) => {
      const h = k32.CreateNamedPipeW(
        ptr(utf16z(name + suffix)),
        PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE,
        PIPE_REJECT_REMOTE_CLIENTS,
        1,
        1 << 17,
        1 << 17,
        0,
        null,
      )
      if (h === 0n || h === 0xffffffffffffffffn)
        throw new Error(`could not create a pipe (error ${k32.GetLastError()})`)
      return h
    }
    const inPipe = pipe("-in")
    const outPipe = pipe("-out")
    const closePipes = () => {
      k32.CloseHandle(inPipe)
      k32.CloseHandle(outPipe)
    }
    try {
      const hpc = new BigUint64Array(1)
      // a session's screen can already hold output (a setup script, or the agent before a resume):
      // the console asks where the cursor is (the daemon's mirror answers) and carries on from there.
      const hr = conpty.ConptyCreatePseudoConsole(
        coord(this.opts.cols, this.opts.rows),
        inPipe,
        outPipe,
        PSEUDOCONSOLE_INHERIT_CURSOR,
        ptr(hpc),
      )
      if (hr !== 0) throw new Error(`could not create a pseudoconsole (HRESULT 0x${(hr >>> 0).toString(16)})`)
      this.hpc = hpc[0]!
      // OpenConsole owns duplicates of the pipe handles; ours only need to last until we connect.
      this.output = net.connect(name + "-out")
      this.input = net.connect(name + "-in")
      await Promise.all(
        [this.output, this.input].map(
          (s) => new Promise<void>((resolve, reject) => s.once("connect", resolve).once("error", reject)),
        ),
      )
    } catch (e) {
      closePipes()
      this.teardown()
      throw e
    }
    closePipes()
    this.output.on("data", (d: Buffer) => this.opts.onData(new Uint8Array(d.buffer, d.byteOffset, d.byteLength)))
    this.output.on("end", () => (this.outputEnded = true))
    this.output.on("close", () => (this.outputEnded = true))
    this.output.on("error", () => (this.outputEnded = true))
    this.input.on("error", () => {})

    // the pseudoconsole is handed to the process through an attribute list.
    const size = new BigUint64Array(1)
    k32.InitializeProcThreadAttributeList(null, 1, 0, ptr(size))
    const attrs = new Uint8Array(Number(size[0]))
    if (!k32.InitializeProcThreadAttributeList(ptr(attrs), 1, 0, ptr(size)))
      throw this.fail("could not prepare the process attributes")
    try {
      if (
        !k32.UpdateProcThreadAttribute(ptr(attrs), 0, PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, this.hpc, 8n, null, null)
      ) {
        throw this.fail("could not attach the pseudoconsole")
      }
      const si = new Uint8Array(112) // STARTUPINFOEXW
      const view = new DataView(si.buffer)
      view.setUint32(0, si.byteLength, true)
      // no standard handles of the daemon's: the process gets the pseudoconsole's.
      view.setUint32(60, STARTF_USESTDHANDLES, true)
      view.setBigUint64(104, BigInt(ptr(attrs)), true)
      const pi = new Uint8Array(24) // PROCESS_INFORMATION
      const cmdline = utf16z(this.opts.argv.map(quoteArg).join(" "))
      const env = environmentBlock(this.opts.env)
      const ok = k32.CreateProcessW(
        null,
        ptr(cmdline),
        null,
        null,
        0,
        EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT,
        ptr(env),
        ptr(utf16z(this.opts.cwd)),
        ptr(si),
        ptr(pi),
      )
      if (!ok)
        throw Object.assign(this.fail(`could not start ${this.opts.argv[0]} (error ${k32.GetLastError()})`), {
          launch: true,
        })
      this.hProcess = BigInt(read.u64(ptr(pi), 0))
      this.hThread = BigInt(read.u64(ptr(pi), 8))
      this.pid = read.u32(ptr(pi), 16)
    } finally {
      k32.DeleteProcThreadAttributeList(ptr(attrs))
    }
    // from here OpenConsole exits once the last process on it does, which ends the output.
    conpty.ConptyReleasePseudoConsole(this.hpc)
    this.exitTimer = setInterval(() => this.checkExit(), 150)
    return this.pid
  }

  private fail(message: string): Error {
    this.teardown()
    return new Error(message)
  }

  write(data: Uint8Array | string) {
    if (!this.finished && this.input && !this.input.destroyed) this.input.write(data)
  }

  resize(cols: number, rows: number) {
    if (!this.finished && this.hpc) libs()?.conpty.ConptyResizePseudoConsole(this.hpc, coord(cols, rows))
  }

  kill() {
    if (!this.finished && this.hProcess) libs()?.k32.TerminateProcess(this.hProcess, 1)
  }

  private checkExit() {
    const k32 = libs()!.k32
    if (this.finished || k32.WaitForSingleObject(this.hProcess, 0) !== WAIT_OBJECT_0) return
    const code = new Uint32Array(1)
    k32.GetExitCodeProcess(this.hProcess, ptr(code))
    clearInterval(this.exitTimer!)
    this.exitTimer = null
    // let the last output arrive: the stream ends when OpenConsole does, unless a process the agent
    // left running in the background keeps it open.
    const started = Date.now()
    const drain = setInterval(() => {
      if (!this.outputEnded && Date.now() - started < 1500) return
      clearInterval(drain)
      this.finished = true
      this.teardown()
      this.opts.onExit(code[0] === STILL_ACTIVE ? -1 : code[0]!)
    }, 25)
  }

  /** close the pipes first, so closing the pseudoconsole never waits on output nobody reads. */
  private teardown() {
    const l = libs()
    this.output?.destroy()
    this.input?.destroy()
    if (this.hpc) l?.conpty.ConptyClosePseudoConsole(this.hpc)
    for (const h of [this.hProcess, this.hThread]) if (h) l?.k32.CloseHandle(h)
    this.hpc = this.hProcess = this.hThread = 0n
    if (this.exitTimer) clearInterval(this.exitTimer)
  }
}
