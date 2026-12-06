/**
 * a load test of the TypeScript daemon. for each count of agents, a fresh daemon (the built executable, as
 * installed) runs that many stand-in agents (scripts/load-agent.cjs) at once, each streaming output and firing
 * its hooks every turn, with a client attached to each (its own connection, as a terminal running `arco attach`
 * has) and one subscribed to events (as the dashboard is). over the measuring window it records:
 *   cpu, memory     the daemon process alone, sampled every 500 ms
 *   loop lag        round trip of a no-op request (hello) every 50 ms, less the idle daemon's
 *   screen          round trip of session.screen on a random session, every 200 ms
 *   attach          from session.attach to the first byte of its snapshot, on a random session, every second
 *   hook            a hook command as the agent runs it (bash, then `arco hook`), start to exit
 *   hook → status   from a hook's start to the status it reports reaching the subscribed client
 *   output          bytes the attached clients received against what the agents wrote
 *
 *   bun run build && bun scripts/load.ts [1,5,10,20,30] [--rate=24000] [--turn=3000] [--seconds=30] [--json]
 * --priority (Windows) runs the daemon and this script above normal priority: when the agents' processes fill
 * the machine, what's left is the daemon's own limit.
 */
import os from "node:os"
import path from "node:path"
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dlopen, FFIType as T, ptr } from "bun:ffi"

const root = path.resolve(import.meta.dir, "..")
const win = process.platform === "win32"
const exe = path.join(root, "dist", win ? "arco.exe" : "arco")
if (!existsSync(exe)) {
  console.error("no built arco: bun run build")
  process.exit(1)
}
const args = process.argv.slice(2)
const flag = (name: string, fallback: number) => {
  const a = args.find((x) => x.startsWith(`--${name}=`))
  return a ? Number(a.split("=")[1]) : fallback
}
const steps = (args.find((a) => !a.startsWith("--")) ?? "1,5,10,20,30").split(",").map(Number)
const rate = flag("rate", 24000)
const turnMs = flag("turn", 3000)
const seconds = flag("seconds", 30)
const asJson = args.includes("--json")
const priority = args.includes("--priority")

/** a process above normal priority (Windows): it gets the cpu before the agents do. */
function abovenormal(pid: number) {
  if (!win) return
  const k32 = dlopen("kernel32.dll", {
    OpenProcess: { args: [T.u32, T.i32, T.u32], returns: T.u64 },
    SetPriorityClass: { args: [T.u64, T.u32], returns: T.i32 },
    CloseHandle: { args: [T.u64], returns: T.i32 },
  }).symbols
  // PROCESS_SET_INFORMATION; ABOVE_NORMAL_PRIORITY_CLASS
  const h = k32.OpenProcess(0x0200, 0, pid)
  if (!h) return
  k32.SetPriorityClass(h, 0x8000)
  k32.CloseHandle(h)
}
if (priority) abovenormal(process.pid)
const say = (s: string) => !asJson && console.error(s)

// ---------------------------------------------------------------- the daemon's cpu and memory

interface Sample {
  cpu: number
  wall: number
  workingSet: number
  privateBytes: number
}

/** the cpu time (ms) and memory (bytes) of a process, from the operating system. */
const sampler = (() => {
  if (win) {
    const k32 = dlopen("kernel32.dll", {
      OpenProcess: { args: [T.u32, T.i32, T.u32], returns: T.u64 },
      GetProcessTimes: { args: [T.u64, T.ptr, T.ptr, T.ptr, T.ptr], returns: T.i32 },
      K32GetProcessMemoryInfo: { args: [T.u64, T.ptr, T.u32], returns: T.i32 },
      CloseHandle: { args: [T.u64], returns: T.i32 },
    }).symbols
    return (pid: number): Sample | null => {
      // PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ
      const h = k32.OpenProcess(0x1000 | 0x0010, 0, pid)
      if (!h) return null
      try {
        const times = new BigUint64Array(4)
        if (!k32.GetProcessTimes(h, ptr(times), ptr(times, 8), ptr(times, 16), ptr(times, 24))) return null
        // PROCESS_MEMORY_COUNTERS_EX: working set at 16, private usage at 72.
        const mem = new BigUint64Array(10)
        new Uint32Array(mem.buffer)[0] = 80
        if (!k32.K32GetProcessMemoryInfo(h, ptr(mem), 80)) return null
        return {
          cpu: Number(times[2]! + times[3]!) / 10_000,
          wall: performance.now(),
          workingSet: Number(mem[2]),
          privateBytes: Number(mem[9]),
        }
      } finally {
        k32.CloseHandle(h)
      }
    }
  }
  return (pid: number): Sample | null => {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]!.split(" ")
      const status = readFileSync(`/proc/${pid}/status`, "utf8")
      const kb = (name: string) => Number(new RegExp(`${name}:\\s+(\\d+)`).exec(status)?.[1] ?? 0) * 1024
      return {
        cpu: ((Number(stat[11]) + Number(stat[12])) * 1000) / 100,
        wall: performance.now(),
        workingSet: kb("VmRSS"),
        privateBytes: kb("RssAnon"),
      }
    } catch {
      return null
    }
  }
})()

/** the whole machine's busy and total cpu time so far (ms), to tell the daemon's limits from the machine's. */
const machine = (() => {
  if (win) {
    const k32 = dlopen("kernel32.dll", {
      GetSystemTimes: { args: [T.ptr, T.ptr, T.ptr], returns: T.i32 },
    }).symbols
    return () => {
      // idle, kernel (which includes idle) and user time, across every core.
      const t = new BigUint64Array(3)
      k32.GetSystemTimes(ptr(t), ptr(t, 8), ptr(t, 16))
      const total = Number(t[1]! + t[2]!) / 10_000
      return { busy: total - Number(t[0]!) / 10_000, total }
    }
  }
  return () => {
    const f = readFileSync("/proc/stat", "utf8").split("\n")[0]!.trim().split(/\s+/).slice(1).map(Number)
    const total = f.reduce((a, b) => a + b, 0) * 10
    return { busy: total - (f[3]! + f[4]!) * 10, total }
  }
})()

// ---------------------------------------------------------------- numbers

const pct = (xs: number[], p: number) => {
  if (!xs.length) return Number.NaN
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!
}
const ms = (n: number) => (Number.isFinite(n) ? `${n < 10 ? n.toFixed(1) : Math.round(n)}` : "-")
const mb = (n: number) => `${(n / 1024 / 1024).toFixed(0)}`

interface Step {
  agents: number
  cpu: { avg: number; max: number }
  memory: { idleWorkingSet: number; workingSet: number; privateBytes: number; perAgent: number }
  loopLag: { idleP50: number; p50: number; p95: number; p99: number; max: number }
  screen: { p50: number; p95: number; max: number; count: number }
  attach: { p50: number; p95: number; max: number; count: number }
  hook: { p50: number; p95: number; max: number; count: number; failed: number }
  hookToStatus: { p50: number; p95: number; max: number; count: number; missed: number }
  output: { written: number; received: number }
  /** the machine's cpu, busy over the window (% of all cores). */
  machineCpu: number
  /** the same before the agents started: what else the machine was doing. */
  machineIdleCpu: number
  /** under the same load: an `arco hook` process on its own (start, request, exit), and bash doing nothing. */
  hookAlone: { p50: number; p95: number }
  bashAlone: { p50: number; p95: number }
  errors: string[]
}

// ---------------------------------------------------------------- one step

async function step(agents: number): Promise<Step> {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "arco-load-"))
  const repo = path.join(tmp, "repo")
  const bin = path.join(tmp, "bin")
  mkdirSync(repo, { recursive: true })
  mkdirSync(bin, { recursive: true })
  const git = (...a: string[]) => Bun.spawnSync(["git", ...a], { cwd: repo, windowsHide: true })
  git("init", "-q", "-b", "main")
  writeFileSync(path.join(repo, "README.md"), "# load\n")
  git("add", "-A")
  git("-c", "user.email=t@e", "-c", "user.name=t", "commit", "-qm", "init")
  // the stand-in agent as `claude` on the path.
  copyFileSync(path.join(import.meta.dir, "load-agent.cjs"), path.join(bin, "load-agent.cjs"))
  // as npm writes a shim, which the daemon reads to run the program itself.
  if (win) writeFileSync(path.join(bin, "claude.cmd"), `@ECHO off\r\nnode "%dp0%\\load-agent.cjs" %*\r\n`)
  else {
    writeFileSync(path.join(bin, "claude"), `#!/bin/sh\nexec node "${path.join(bin, "load-agent.cjs")}" "$@"\n`)
    Bun.spawnSync(["chmod", "+x", path.join(bin, "claude")])
  }
  const results = path.join(tmp, "hooks.jsonl")
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && k.toUpperCase() !== "PATH") env[k] = v
  Object.assign(env, {
    PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
    ARCO_HOME: path.join(tmp, "home"),
    ARCO_SOCKET: win ? `\\\\.\\pipe\\arco-load-${process.pid}-${agents}` : path.join(tmp, "s.sock"),
    ARCO_SELF: JSON.stringify([exe]),
    ARCO_AGENTS_DIR: path.join(tmp, "agents"),
    ARCO_GEMINI_HOME: path.join(tmp, "gemini"),
    CLAUDE_CONFIG_DIR: path.join(tmp, "claude"),
    CODEX_HOME: path.join(tmp, "codex"),
    XDG_DATA_HOME: path.join(tmp, "xdg"),
    LOAD_RESULTS: results,
    LOAD_RATE: String(rate),
    LOAD_TURN_MS: String(turnMs),
  })
  for (const k of ["ARCO_SESSION_ID", "ARCO_DAEMON_COMMAND", "ARCO_WATCH"]) delete env[k]
  writeFileSync(results, "")

  const errors: string[] = []
  const started = Bun.spawnSync([exe, "daemon", "start", "--json"], { env, windowsHide: true })
  if (started.exitCode !== 0) throw new Error(`the daemon didn't start: ${started.stderr.toString()}`)
  const daemonPid = JSON.parse(started.stdout.toString()).pid as number
  if (priority) abovenormal(daemonPid)
  Object.assign(process.env, { ARCO_HOME: env.ARCO_HOME, ARCO_SOCKET: env.ARCO_SOCKET })
  const { ArcoClient } = await import("../packages/core/src/index.ts")
  const connect = (client: string) => ArcoClient.connect({ client, autostart: false })
  const probe = await connect("load-probe")

  const pings = async (forMs: number) => {
    const out: number[] = []
    const end = performance.now() + forMs
    while (performance.now() < end) {
      const t = performance.now()
      await probe.request("hello", { client: "load-probe" })
      out.push(performance.now() - t)
      await Bun.sleep(50)
    }
    return out
  }
  const machineIdleStart = machine()
  const idlePings = await pings(3000)
  const machineIdleEnd = machine()
  const idleSample = sampler(daemonPid)

  // the dashboard: subscribed, noting each session's status as it changes.
  const dashboard = await connect("load-dashboard")
  const statuses: { sid: string; status: string; at: number }[] = []
  dashboard.on("session.updated", (s: any) => {
    const last = statuses.findLast((x) => x.sid === s.id)
    if (!last || last.status !== s.status) statuses.push({ sid: s.id, status: s.status, at: Date.now() })
  })
  await dashboard.request("subscribe")

  say(`  ${agents} agent(s): starting`)
  const ids: string[] = []
  for (let i = 0; i < agents; i++) {
    const s = await probe.request("session.create", {
      agent: "claude",
      cwd: repo,
      worktree: false,
      title: `load ${i + 1}`,
      prompt: "work",
      cols: 120,
      rows: 32,
    })
    ids.push(s.id)
  }
  // a client attached to each session, each on its own connection.
  let received = 0
  const viewers = await Promise.all(
    ids.map(async (id) => {
      const c = await connect("load-viewer")
      await c.attach(id, { cols: 120, rows: 32, onData: (d) => (received += d.length) })
      return c
    }),
  )
  await Bun.sleep(5000)
  if (args.includes("--debug")) {
    const first = await probe.request("session.get", { id: ids[0]! })
    const shown = await probe.request("session.screen", { id: ids[0]! })
    say(`  first session: ${first.status} ${JSON.stringify(first.meta)}
${shown.text}`)
  }

  // the measuring window.
  const t0 = Date.now()
  const windowEnd = performance.now() + seconds * 1000
  const receivedAtStart = received
  const samples: Sample[] = []
  const screen: number[] = []
  const attach: number[] = []
  const pick = () => ids[Math.floor(Math.random() * ids.length)]!
  const sampling = (async () => {
    while (performance.now() < windowEnd) {
      const s = sampler(daemonPid)
      if (s) samples.push(s)
      await Bun.sleep(500)
    }
  })()
  const screening = (async () => {
    while (performance.now() < windowEnd) {
      const t = performance.now()
      await probe.request("session.screen", { id: pick() }).catch((e: Error) => errors.push(`screen: ${e.message}`))
      screen.push(performance.now() - t)
      await Bun.sleep(200)
    }
  })()
  const attaching = (async () => {
    const c = await connect("load-attach")
    while (performance.now() < windowEnd) {
      const t = performance.now()
      let first = 0
      const a = await c.attach(pick(), {
        cols: 120,
        rows: 32,
        interactive: false,
        onData: () => {
          if (!first) first = performance.now()
        },
      })
      while (!first && performance.now() - t < 10_000) await Bun.sleep(1)
      attach.push((first || performance.now()) - t)
      await a.detach()
      await Bun.sleep(1000)
    }
    c.close()
  })()
  const hookAlone: number[] = []
  const bashAlone: number[] = []
  const timed = async (argv: string[], stdin?: string) => {
    const t = performance.now()
    const p = Bun.spawn(argv, {
      env: { ...env, ARCO_SESSION_ID: "load-probe" },
      stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
      stdout: "ignore",
      stderr: "ignore",
      windowsHide: true,
    })
    await p.exited
    return performance.now() - t
  }
  const probingHooks = (async () => {
    while (performance.now() < windowEnd) {
      hookAlone.push(await timed([exe, "hook", "claude", "Notification"], '{"hook_event_name":"Notification"}'))
      bashAlone.push(await timed([win ? "bash" : "/bin/sh", "-c", "true"]))
      await Bun.sleep(1000)
    }
  })()
  const machineAtStart = machine()
  const lags = await pings(seconds * 1000)
  await Promise.all([sampling, screening, attaching, probingHooks])
  const machineAtEnd = machine()
  const t1 = Date.now()
  const receivedInWindow = received - receivedAtStart
  const last = sampler(daemonPid)

  // hooks that started in the window, and when the status each reports reached the dashboard.
  await Bun.sleep(1500)
  const records = readFileSync(results, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l))
  // what the agents wrote in the window: each one's count at its end less its count at its start.
  const countAt = (sid: string, at: number) =>
    records.filter((r) => r.event === "bytes" && r.sid === sid && r.at <= at).at(-1)?.total ?? 0
  const written = ids.reduce((sum, id) => sum + countAt(id, t1) - countAt(id, t0), 0)
  const hooks = records.filter(
    (h) => h.start >= t0 && h.start <= t1 && (h.event === "UserPromptSubmit" || h.event === "Stop"),
  )
  const hookMs = hooks.map((h) => h.end - h.start)
  const toStatus: number[] = []
  let missed = 0
  for (const h of hooks) {
    const want = h.event === "Stop" ? "waiting" : "working"
    const seen = statuses.find((s) => s.sid === h.sid && s.status === want && s.at >= h.start && s.at - h.start < 5000)
    if (seen) toStatus.push(seen.at - h.start)
    else missed++
  }

  for (const v of viewers) v.close()
  dashboard.close()
  await probe.request("daemon.stop", {}).catch(() => {})
  probe.close()
  await Bun.sleep(1500)
  try {
    rmSync(tmp, { recursive: true, force: true })
  } catch {}

  const cpuAvg =
    samples.length > 1
      ? ((samples.at(-1)!.cpu - samples[0]!.cpu) / (samples.at(-1)!.wall - samples[0]!.wall)) * 100
      : Number.NaN
  const cpuMax = Math.max(
    ...samples.slice(1).map((s, i) => ((s.cpu - samples[i]!.cpu) / (s.wall - samples[i]!.wall)) * 100),
  )
  const idleLag = pct(idlePings, 50)
  const lagOver = lags.map((l) => Math.max(0, l - idleLag))
  return {
    agents,
    cpu: { avg: cpuAvg, max: cpuMax },
    memory: {
      idleWorkingSet: idleSample?.workingSet ?? 0,
      workingSet: last?.workingSet ?? 0,
      privateBytes: last?.privateBytes ?? 0,
      perAgent: last && idleSample ? (last.workingSet - idleSample.workingSet) / agents : 0,
    },
    loopLag: {
      idleP50: idleLag,
      p50: pct(lagOver, 50),
      p95: pct(lagOver, 95),
      p99: pct(lagOver, 99),
      max: Math.max(...lagOver),
    },
    screen: { p50: pct(screen, 50), p95: pct(screen, 95), max: Math.max(...screen), count: screen.length },
    attach: { p50: pct(attach, 50), p95: pct(attach, 95), max: Math.max(...attach), count: attach.length },
    hook: {
      p50: pct(hookMs, 50),
      p95: pct(hookMs, 95),
      max: Math.max(...hookMs),
      count: hookMs.length,
      failed: hooks.filter((h) => h.code !== 0).length,
    },
    hookToStatus: {
      p50: pct(toStatus, 50),
      p95: pct(toStatus, 95),
      max: Math.max(...toStatus),
      count: toStatus.length,
      missed,
    },
    output: { written, received: receivedInWindow },
    machineIdleCpu:
      ((machineIdleEnd.busy - machineIdleStart.busy) / (machineIdleEnd.total - machineIdleStart.total)) * 100,
    machineCpu: ((machineAtEnd.busy - machineAtStart.busy) / (machineAtEnd.total - machineAtStart.total)) * 100,
    hookAlone: { p50: pct(hookAlone, 50), p95: pct(hookAlone, 95) },
    bashAlone: { p50: pct(bashAlone, 50), p95: pct(bashAlone, 95) },
    errors: errors.slice(0, 5),
  }
}

// ---------------------------------------------------------------- the run

say(`arco load test: ${exe}, ${rate} B/s of output per agent, a turn every ${turnMs} ms, ${seconds} s per step`)
// what bash alone costs before a hook does anything (Claude Code runs hooks through it on Windows).
const bashCost: number[] = []
for (let i = 0; i < 10; i++) {
  const t = performance.now()
  Bun.spawnSync([win ? "bash" : "/bin/sh", "-c", "true"], { windowsHide: true })
  bashCost.push(performance.now() - t)
}
const results: Step[] = []
for (const n of steps) results.push(await step(n))

if (asJson) {
  console.log(JSON.stringify({ rate, turnMs, seconds, bashP50: pct(bashCost, 50), steps: results }, null, 2))
} else {
  const rows = [
    ["agents", ...results.map((r) => String(r.agents))],
    ["daemon cpu avg / max (% of a core)", ...results.map((r) => `${ms(r.cpu.avg)} / ${ms(r.cpu.max)}`)],
    [
      "machine cpu busy: before / during (% of all cores)",
      ...results.map((r) => `${ms(r.machineIdleCpu)} / ${ms(r.machineCpu)}`),
    ],
    [
      "daemon memory: working set / private (MB)",
      ...results.map((r) => `${mb(r.memory.workingSet)} / ${mb(r.memory.privateBytes)}`),
    ],
    ["  per agent over idle (MB)", ...results.map((r) => mb(r.memory.perAgent))],
    [
      "loop lag over idle p50 / p99 / max (ms)",
      ...results.map((r) => `${ms(r.loopLag.p50)} / ${ms(r.loopLag.p99)} / ${ms(r.loopLag.max)}`),
    ],
    [
      "screen p50 / p95 / max (ms)",
      ...results.map((r) => `${ms(r.screen.p50)} / ${ms(r.screen.p95)} / ${ms(r.screen.max)}`),
    ],
    [
      "attach to snapshot p50 / p95 / max (ms)",
      ...results.map((r) => `${ms(r.attach.p50)} / ${ms(r.attach.p95)} / ${ms(r.attach.max)}`),
    ],
    [
      "hook command p50 / p95 / max (ms)",
      ...results.map((r) => `${ms(r.hook.p50)} / ${ms(r.hook.p95)} / ${ms(r.hook.max)}`),
    ],
    [
      "hook → status p50 / p95 / max (ms)",
      ...results.map((r) => `${ms(r.hookToStatus.p50)} / ${ms(r.hookToStatus.p95)} / ${ms(r.hookToStatus.max)}`),
    ],
    ["  arco hook alone p50 / p95 (ms)", ...results.map((r) => `${ms(r.hookAlone.p50)} / ${ms(r.hookAlone.p95)}`)],
    ["  bash alone p50 / p95 (ms)", ...results.map((r) => `${ms(r.bashAlone.p50)} / ${ms(r.bashAlone.p95)}`)],
    [
      "hooks: run / failed / status missed",
      ...results.map((r) => `${r.hook.count} / ${r.hook.failed} / ${r.hookToStatus.missed}`),
    ],
    [
      "output received / written by agents (MB)",
      ...results.map((r) => `${(r.output.received / 1e6).toFixed(2)} / ${(r.output.written / 1e6).toFixed(2)}`),
    ],
  ]
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map((r) => r[i]!.length)))
  for (const r of rows)
    console.log(r.map((c, i) => (i === 0 ? c.padEnd(widths[i]!) : c.padStart(widths[i]!))).join("  "))
  console.log(
    `idle loop round trip ${ms(results[0]?.loopLag.idleP50 ?? Number.NaN)} ms; bash alone ${ms(pct(bashCost, 50))} ms`,
  )
  for (const r of results) if (r.errors.length) console.log(`${r.agents} agents: ${r.errors.join("; ")}`)
}
process.exit(0)
