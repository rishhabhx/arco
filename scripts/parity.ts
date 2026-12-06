/**
 * how far the Rust daemon (crates/arcod) has come: the requests it answers, area by area, against the ones in
 * spec/methods.json; with --tests, which of the CLI's end-to-end test files pass with arcod as their daemon.
 *   cargo build -p arcod && bun scripts/parity.ts [--tests] [name ...]
 * names pick test files by part of their name (`--tests projects accounts`). --json prints one document.
 * --strict exits 1 unless every test file run passes (CI holds arcod to the ones it passes).
 */
import os from "node:os"
import path from "node:path"
import { existsSync, readdirSync, readFileSync } from "node:fs"

const root = path.resolve(import.meta.dir, "..")
const arcod = path.join(root, "target", "debug", process.platform === "win32" ? "arcod.exe" : "arcod")
const args = process.argv.slice(2)
const json = args.includes("--json")
const withTests = args.includes("--tests")
const strict = args.includes("--strict")
const names = args.filter((a) => !a.startsWith("--"))

if (!existsSync(arcod)) {
  console.error("arcod isn't built: cargo build -p arcod")
  process.exit(1)
}
const listed = Bun.spawnSync([arcod, "--methods"], { stdout: "pipe", stderr: "pipe", windowsHide: true })
const answered = new Set<string>(JSON.parse(listed.stdout.toString()))
const spec: { methods: Record<string, string[]> } = JSON.parse(
  readFileSync(path.join(root, "spec/methods.json"), "utf8"),
)

const areas = Object.entries(spec.methods).map(([area, methods]) => ({
  area,
  answered: methods.filter((m) => answered.has(m)),
  missing: methods.filter((m) => !answered.has(m)),
}))
const total = areas.reduce((n, a) => n + a.answered.length + a.missing.length, 0)

/** one test file run against arcod: its passes and failures, or why it didn't finish. */
interface FileRun {
  file: string
  pass: number
  fail: number
  skip: number
  ms: number
  note: string | null
}

// each file gets its own arco (the tests isolate themselves); a file still running after this long is stopped.
const FILE_LIMIT_MS = 240_000

async function runFile(file: string): Promise<FileRun> {
  const t0 = Date.now()
  const p = Bun.spawn([process.execPath, "test", "--timeout=30000", file], {
    cwd: root,
    env: { ...process.env, ARCO_DAEMON_COMMAND: JSON.stringify([arcod]) },
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  })
  const timer = setTimeout(() => p.kill(), FILE_LIMIT_MS)
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  clearTimeout(timer)
  const text = out + err
  const count = (word: string) => Number(new RegExp(`^\\s*(\\d+) ${word}$`, "m").exec(text)?.[1] ?? 0)
  const timedOut = Date.now() - t0 >= FILE_LIMIT_MS
  return {
    file: path.basename(file),
    pass: count("pass"),
    fail: count("fail"),
    skip: count("skip"),
    ms: Date.now() - t0,
    note: timedOut ? `stopped after ${FILE_LIMIT_MS / 1000} s` : null,
  }
}

let files: FileRun[] = []
if (withTests) {
  const dir = path.join(root, "packages", "cli", "test")
  const all = readdirSync(dir)
    .filter((f) => f.endsWith(".test.ts") && f !== "arcod.test.ts")
    .filter((f) => !names.length || names.some((n) => f.includes(n)))
    .map((f) => path.join(dir, f))
  // fewer at once than the suite runs: a failing file often waits out its time limits.
  const workers = Math.max(1, Math.min(6, os.availableParallelism()))
  const queue = [...all]
  const take = async () => {
    for (let f = queue.shift(); f; f = queue.shift()) {
      const r = await runFile(f)
      files.push(r)
      if (!json) console.error(`  ${r.fail || r.note ? "✗" : "✓"} ${r.file}  ${r.pass} pass, ${r.fail} fail`)
    }
  }
  await Promise.all(Array.from({ length: workers }, take))
  files = files.sort((a, b) => a.file.localeCompare(b.file))
}

if (json) {
  console.log(JSON.stringify({ answered: answered.size, total, areas, files: withTests ? files : null }, null, 2))
} else {
  console.log(`arcod answers ${answered.size} of the ${total} requests in spec/methods.json`)
  for (const a of areas) {
    const n = a.answered.length + a.missing.length
    console.log(`  ${a.area.padEnd(10)} ${String(a.answered.length).padStart(3)}/${n}  ${a.answered.join(" ")}`)
  }
  if (withTests) {
    const passing = files.filter((f) => !f.fail && !f.note && f.pass)
    const tests = files.reduce((n, f) => n + f.pass, 0)
    const failed = files.reduce((n, f) => n + f.fail, 0)
    console.log(
      `\ntest files passing with arcod: ${passing.length} of ${files.length} (${tests} tests pass, ${failed} fail)`,
    )
    for (const f of files) {
      const mark = !f.fail && !f.note && f.pass ? "✓" : "✗"
      const extra = f.note ? `  ${f.note}` : ""
      console.log(
        `  ${mark} ${f.file.padEnd(28)} ${String(f.pass).padStart(3)} pass ${String(f.fail).padStart(3)} fail${extra}`,
      )
    }
  }
}

if (strict && files.some((f) => f.fail || f.note || !f.pass)) process.exit(1)
