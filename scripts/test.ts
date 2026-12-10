/**
 * the test suite: the core's and the CLI's tests run their files in parallel, one worker per core but at most 8
 * (each test starts daemons, terminals and stand-in agents; more workers than that overload the
 * machine and its timings), then the dashboard's tests. a test or setup hook that gives no time
 * limit of its own gets 30 seconds, not bun's 5: on a busy machine making a few repositories and
 * starting a daemon can take longer than 5.
 *   bun run test
 */
import os from "node:os"
import path from "node:path"

const root = path.resolve(import.meta.dir, "..")
const workers = Math.max(1, Math.min(8, os.availableParallelism()))
const run = (args: string[], cwd: string) =>
  Bun.spawnSync([process.execPath, "test", ...args], {
    cwd,
    stdio: ["inherit", "inherit", "inherit"],
    env: process.env,
  }).exitCode
const cli = run(
  [`--parallel=${workers}`, "--timeout=30000", "packages/core/test", "packages/cli/test", "services/relay/test"],
  root,
)
const tui = run([], path.join(root, "packages/tui"))
process.exit(cli || tui ? 1 : 0)
