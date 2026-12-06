/**
 * performance check for the built executable, against this machine's saved baseline:
 *   bun run bench            build, measure, compare; exit 1 if anything is >15% worse
 *   bun run bench --save     build, measure, and save the numbers as the baseline
 *   options: --no-build  --threshold 0.15  --runs 21
 *
 * what's measured, in an isolated home with generated agent records (never the real ones):
 *   command    `arco --version`, from start to exit
 *   hook       `arco hook claude Stop` with no daemon (agents run one per prompt and turn), and arco-hook's when
 *              it was built
 *   ls         `arco ls --json` with the daemon up
 *   dashboard  from start until the dashboard's start screen is drawn
 *   scan       the daemon's first read of the records: time, longest stall, peak memory
 *   daemon     the daemon's memory at its peak and once it settles
 * the baseline is per machine (.bench/baseline.json, not committed): times differ between machines.
 * other programs running make times noisy, so a time is the 25th percentile of its runs, the scan
 * the best of three, and a number counts as worse only past the threshold plus 5 ms (or 3 MB).
 */
import path from "node:path"
import os from "node:os"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"

const root = path.resolve(import.meta.dir, "..")
const args = process.argv.slice(2)
const flag = (name: string) => args.includes(`--${name}`)
const value = (name: string, fallback: number) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 ? Number(args[i + 1]) : fallback
}

// a child run: the record scan in a fresh process, so its memory is its own.
if (args[0] === "--scan-child") await scanChild(args[1]!)

const RUNS = value("runs", 21)
const THRESHOLD = value("threshold", 0.15)
const exe = path.join(root, "dist", process.platform === "win32" ? "arco.exe" : "arco")
const hookExe = path.join(root, "dist", process.platform === "win32" ? "arco-hook.exe" : "arco-hook")
const baselineFile = path.join(root, ".bench", "baseline.json")

type Metrics = Record<string, number>
const LABELS: Record<string, string> = {
  command_ms: "command start (ms)",
  hook_ms: "agent hook (ms)",
  native_hook_ms: "agent hook, arco-hook (ms)",
  ls_ms: "arco ls, daemon up (ms)",
  dashboard_ms: "dashboard start screen (ms)",
  scan_ms: "first record scan (ms)",
  scan_stall_ms: "longest stall during it (ms)",
  scan_peak_mb: "its peak memory (MB)",
  daemon_peak_mb: "daemon peak memory (MB)",
  daemon_settled_mb: "daemon settled memory (MB)",
}

if (!flag("no-build")) {
  const b = Bun.spawnSync([process.execPath, path.join(root, "scripts", "build.ts")], {
    stdout: "inherit",
    stderr: "inherit",
  })
  if (b.exitCode !== 0) process.exit(1)
}
if (!existsSync(exe)) {
  console.error(`${exe} not found; run: bun run build`)
  process.exit(2)
}

const tmp = mkdtempSync(path.join(os.tmpdir(), "arco-bench-"))
const work = path.join(tmp, "work")
mkdirSync(work, { recursive: true })
const env: Record<string, string> = {
  ...(process.env as Record<string, string>),
  ARCO_HOME: path.join(tmp, "home"),
  ARCO_AGENTS_DIR: path.join(tmp, "agents"),
  ARCO_GEMINI_HOME: path.join(tmp, "gemini"),
  ARCO_SOCKET: process.platform === "win32" ? `\\\\.\\pipe\\arco-bench-${process.pid}` : path.join(tmp, "s.sock"),
  CLAUDE_CONFIG_DIR: path.join(tmp, "claude"),
  CODEX_HOME: path.join(tmp, "codex"),
  GROK_HOME: path.join(tmp, "grok"),
  XDG_DATA_HOME: path.join(tmp, "xdg"),
}
delete env.ARCO_SELF
delete env.ARCO_SESSION_ID

/** the 25th percentile: interference only ever adds time, so the faster runs are the truer ones. */
const typical = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 4)]!
function timeRuns(argv: string[], runs: number, input = ""): number {
  const ms: number[] = []
  for (let i = 0; i < runs + 2; i++) {
    const t = performance.now()
    const p = Bun.spawnSync(argv, {
      env,
      cwd: work,
      stdin: Buffer.from(input),
      stdout: "ignore",
      stderr: "pipe",
      windowsHide: true,
    })
    const d = performance.now() - t
    if (p.exitCode !== 0)
      throw new Error(`${argv.slice(1).join(" ")} exited ${p.exitCode}: ${p.stderr.toString().slice(0, 300)}`)
    if (i >= 2) ms.push(d)
  }
  return typical(ms)
}

/** resident memory of a process in MB, now and at its peak (where the system keeps one). */
function memoryOf(pid: number): { now: number; peak: number | null } {
  if (process.platform === "win32") {
    const r = Bun.spawnSync(
      [
        "powershell",
        "-NoProfile",
        "-Command",
        `$p = Get-Process -Id ${pid}; "$($p.WorkingSet64) $($p.PeakWorkingSet64)"`,
      ],
      { stdout: "pipe", windowsHide: true },
    )
    const [now, peak] = r.stdout.toString().trim().split(" ").map(Number)
    return { now: now! / 1048576, peak: peak! / 1048576 }
  }
  if (process.platform === "linux") {
    const status = readFileSync(`/proc/${pid}/status`, "utf8")
    const kb = (key: string) => Number(new RegExp(`${key}:\\s+(\\d+)`).exec(status)?.[1] ?? 0)
    return { now: kb("VmRSS") / 1024, peak: kb("VmHWM") / 1024 }
  }
  const r = Bun.spawnSync(["ps", "-o", "rss=", "-p", String(pid)], { stdout: "pipe" })
  return { now: Number(r.stdout.toString().trim()) / 1024, peak: null }
}

/**
 * Claude Code records like real ones, mostly tool output, in folders that exist: three sessions,
 * about 120 MB, written now (inside the daemon's 12-hour window). generated the same every time.
 */
function writeRecords() {
  const projects = path.join(env.CLAUDE_CONFIG_DIR!, "projects", "bench")
  mkdirSync(projects, { recursive: true })
  const big = "x".repeat(200_000)
  const sizes = [80, 30, 10]
  sizes.forEach((mb, n) => {
    const id = `0000000${n}-0000-4000-8000-000000000000`
    const ts = new Date().toISOString()
    const base = { sessionId: id, cwd: work, gitBranch: "main", entrypoint: "cli", timestamp: ts, isSidechain: false }
    const lines: string[] = [
      JSON.stringify({ ...base, type: "user", message: { role: "user", content: `bench task ${n}` } }),
    ]
    let bytes = 0
    for (let i = 0; bytes < mb * 1048576; i++) {
      const usage = {
        input_tokens: 10,
        output_tokens: 200,
        cache_read_input_tokens: 5000,
        cache_creation_input_tokens: 100,
      }
      const a = JSON.stringify({
        ...base,
        type: "assistant",
        message: {
          id: `msg_${n}_${i}`,
          model: "claude-bench",
          usage,
          stop_reason: "tool_use",
          content: [{ type: "tool_use", id: `t${i}`, name: "Read", input: {} }],
        },
      })
      const u = JSON.stringify({
        ...base,
        type: "user",
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: `t${i}`, content: big }] },
      })
      lines.push(a, u)
      bytes += a.length + u.length + 2
    }
    lines.push(
      JSON.stringify({
        ...base,
        type: "assistant",
        message: {
          id: `msg_${n}_end`,
          model: "claude-bench",
          usage: { input_tokens: 1, output_tokens: 1 },
          stop_reason: "end_turn",
          content: [],
        },
      }),
    )
    writeFileSync(path.join(projects, `${id}.jsonl`), lines.join("\n") + "\n")
  })
}

async function scanChild(claudeDir: string) {
  const { AgentWatcher } = await import(path.join(root, "packages/core/src/records/watch.ts"))
  let peak = 0
  let last = performance.now()
  let stall = 0
  const tick = setInterval(() => {
    const t = performance.now()
    stall = Math.max(stall, t - last)
    last = t
    peak = Math.max(peak, process.memoryUsage.rss())
  }, 1)
  const w = new AgentWatcher({ windowMs: 12 * 3_600_000 })
  last = performance.now()
  const t = performance.now()
  const seen = await w.scan([{ provider: "claude", accountId: "claude:default", dir: claudeDir }], 0)
  const ms = performance.now() - t
  clearInterval(tick)
  peak = Math.max(peak, process.memoryUsage.rss())
  console.log(JSON.stringify({ ms, stall, peakMb: peak / 1048576, seen: seen.length }))
  process.exit(0)
}

/** typical time from spawn until the start screen is drawn, in a hidden terminal. */
async function dashboardStart(runs: number): Promise<number> {
  const { Terminal } = await import(Bun.resolveSync("@xterm/headless", path.join(root, "packages/core")))
  const ms: number[] = []
  for (let i = 0; i < runs + 1; i++) {
    const screen = new Terminal({ cols: 140, rows: 36, allowProposedApi: true })
    const t = performance.now()
    const p = Bun.spawn([exe], { env, cwd: work, terminal: { cols: 140, rows: 36, data: (_t, d) => screen.write(d) } })
    const text = () => {
      const b = screen.buffer.active
      let out = ""
      for (let y = 0; y < 36; y++) out += (b.getLine(y)?.translateToString(true) ?? "") + "\n"
      return out
    }
    while (!text().includes("parallel coding agents") && performance.now() - t < 20_000) await Bun.sleep(5)
    const d = performance.now() - t
    p.kill()
    await p.exited
    if (i > 0) ms.push(d)
  }
  return typical(ms)
}

const baseline: Metrics | null = existsSync(baselineFile)
  ? JSON.parse(readFileSync(baselineFile, "utf8")).metrics
  : null
const isWorse = (k: string, n: number) => {
  const was = baseline?.[k]
  return was !== undefined && n > was * (1 + THRESHOLD) + (k.endsWith("_mb") ? 3 : 5)
}

function scanTimes(): Metrics {
  const scans = Array.from({ length: 3 }, () => {
    const scan = Bun.spawnSync([process.execPath, import.meta.path, "--scan-child", env.CLAUDE_CONFIG_DIR!], {
      env,
      stdout: "pipe",
      stderr: "pipe",
    })
    const s = JSON.parse(scan.stdout.toString().trim().split("\n").pop() ?? "{}")
    if (s.seen !== 3)
      throw new Error(`the record scan saw ${s.seen} sessions, not 3: ${scan.stderr.toString().slice(0, 300)}`)
    return s as { ms: number; stall: number; peakMb: number }
  })
  return {
    scan_ms: Math.min(...scans.map((x) => x.ms)),
    scan_stall_ms: Math.min(...scans.map((x) => x.stall)),
    scan_peak_mb: Math.min(...scans.map((x) => x.peakMb)),
  }
}
const timesWithoutDaemon = (): Metrics => ({
  command_ms: timeRuns([exe, "--version"], RUNS),
  hook_ms: timeRuns([exe, "hook", "claude", "Stop"], RUNS, '{"session_id":"bench"}'),
  // what agents' hooks run when it was built beside arco.
  ...(existsSync(hookExe)
    ? { native_hook_ms: timeRuns([hookExe, "hook", "claude", "Stop"], RUNS, '{"session_id":"bench"}') }
    : {}),
})
const timesWithDaemon = async (): Promise<Metrics> => ({
  ls_ms: timeRuns([exe, "ls", "--json"], Math.max(5, Math.floor(RUNS / 2))),
  dashboard_ms: await dashboardStart(9),
})
/** of the numbers measured again (b), the better of the two measurements; the others are left as they are. */
const better = (a: Metrics, b: Metrics) =>
  Object.fromEntries(Object.keys(b).map((k) => [k, Math.min(a[k] ?? Number.POSITIVE_INFINITY, b[k]!)]))

let now: Metrics = {}
try {
  writeRecords()
  now = { ...scanTimes(), ...timesWithoutDaemon() }

  // the daemon, started on the generated records; its memory once it has read them.
  Bun.spawnSync([exe, "daemon", "start"], { env, cwd: work, stdout: "ignore", stderr: "ignore", windowsHide: true })
  const status = JSON.parse(
    Bun.spawnSync([exe, "daemon", "status", "--json"], { env, stdout: "pipe", windowsHide: true }).stdout.toString(),
  )
  if (!status.pid) throw new Error("the daemon didn't start")
  let peakSeen = 0
  const end = Date.now() + 30_000
  for (;;) {
    peakSeen = Math.max(peakSeen, memoryOf(status.pid).now)
    const ls = JSON.parse(
      Bun.spawnSync([exe, "ls", "--json"], { env, stdout: "pipe", windowsHide: true }).stdout.toString() || "{}",
    )
    if ((ls.sessions ?? []).filter((x: any) => x.kind === "external").length >= 3) break
    if (Date.now() > end) throw new Error("the daemon didn't list the generated sessions within 30 s")
    await Bun.sleep(100)
  }
  Object.assign(now, await timesWithDaemon())
  await Bun.sleep(3000)
  const m = memoryOf(status.pid)
  now.daemon_peak_mb = m.peak ?? Math.max(peakSeen, m.now)
  now.daemon_settled_mb = m.now

  // a time that looks worse is measured again (up to twice): something else running can take the
  // machine for a few seconds. memory isn't: it doesn't depend on what else runs.
  for (let again = 0; again < 2 && !flag("save"); again++) {
    const looksWorse = (keys: string[]) => keys.some((k) => isWorse(k, now[k]!))
    if (!looksWorse(Object.keys(now).filter((k) => k.endsWith("_ms")))) break
    if (looksWorse(["scan_ms", "scan_stall_ms"]))
      Object.assign(now, better(now, scanTimes()), { scan_peak_mb: now.scan_peak_mb })
    if (looksWorse(["command_ms", "hook_ms"])) Object.assign(now, better(now, timesWithoutDaemon()))
    if (looksWorse(["ls_ms", "dashboard_ms"])) Object.assign(now, better(now, await timesWithDaemon()))
  }
} finally {
  Bun.spawnSync([exe, "daemon", "stop"], { env, stdout: "ignore", stderr: "ignore", windowsHide: true })
  await Bun.sleep(500)
  rmSync(tmp, { recursive: true, force: true })
}

const rows = Object.keys(LABELS).map((k) => {
  const was = baseline?.[k]
  return {
    label: LABELS[k]!,
    was,
    now: now[k]!,
    change: was ? (now[k]! - was) / was : null,
    worse: isWorse(k, now[k]!),
  }
})
const fmt = (n: number | undefined) => (n === undefined ? "-" : n >= 100 ? n.toFixed(0) : n.toFixed(1))
console.log(`\n${"".padEnd(30)}${"baseline".padStart(10)}${"now".padStart(10)}${"change".padStart(9)}`)
for (const r of rows) {
  const change = r.change === null ? "" : `${r.change >= 0 ? "+" : ""}${(r.change * 100).toFixed(0)}%`
  console.log(
    `${r.label.padEnd(30)}${fmt(r.was).padStart(10)}${fmt(r.now).padStart(10)}${change.padStart(9)}${r.worse ? "  worse" : ""}`,
  )
}
if (flag("save")) {
  mkdirSync(path.dirname(baselineFile), { recursive: true })
  writeFileSync(
    baselineFile,
    JSON.stringify(
      {
        savedAt: new Date().toISOString(),
        platform: `${process.platform}-${process.arch}`,
        exeBytes: statSync(exe).size,
        metrics: now,
      },
      null,
      2,
    ) + "\n",
  )
  console.log(`\nsaved as this machine's baseline: ${path.relative(root, baselineFile)}`)
} else if (!baseline) {
  console.log("\nno baseline on this machine yet: bun run bench --save")
} else {
  const worse = rows.filter((r) => r.worse)
  console.log(
    worse.length
      ? `\n${worse.length} number(s) more than ${THRESHOLD * 100}% worse than the baseline`
      : `\nnothing more than ${THRESHOLD * 100}% worse than the baseline`,
  )
  process.exit(worse.length ? 1 : 0)
}
