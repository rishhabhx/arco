/**
 * arco's command line: parallel coding agents, orchestrated. Claude Code, Codex, OpenCode and other
 * coding agents run side by side, each in its own git worktree.
 *
 * this file parses the arguments, answers help and version, and runs the command, whose code is
 * loaded only when it runs (commands/<area>.ts).
 *
 * output contract: stdout holds only the result, everything else goes to stderr;
 * --json prints exactly one JSON document; exit 0 done, 1 failed, 2 usage error. errors say what
 * failed and give one exact next command when there is one.
 */
import { ArcoClient } from "@arco/core/client"
import { ArcoError } from "@arco/core/protocol"
import { VERSION } from "@arco/core/version"
import { selfCommand } from "@arco/core/platform/paths"
import { parseArgs } from "./args.ts"
import type { CommandModule } from "./commands/shared.ts"
import { HELP, VALUE_FLAGS } from "./help.ts"
import { runHook } from "./hook.ts"

const sessions = () => import("./commands/sessions.ts")
const changes = () => import("./commands/changes.ts")
const review = () => import("./commands/review.ts")
const subagents = () => import("./commands/subagents.ts")
const projects = () => import("./commands/projects.ts")
const accounts = () => import("./commands/accounts.ts")
const skills = () => import("./commands/skills.ts")
const system = () => import("./commands/system.ts")
const agent = () => import("./commands/agent.ts")
const font = () => import("./commands/font.ts")
const remote = () => import("./commands/remote.ts")

/**
 * the command this arco started as, taken before anything runs: an update renames the running executable aside on
 * Windows, and restarting runs the one now at this path.
 */
const STARTED_AS = selfCommand()

/**
 * the dashboard asked to run again on a newer arco just installed: the same command, in this terminal, waited for
 * (this process only waits, its screen already closed), its exit code passed on.
 */
async function relaunch(argv: string[]): Promise<number> {
  process.stdin.pause()
  process.on("SIGINT", () => {})
  const p = Bun.spawn([...STARTED_AS, ...argv], { stdin: "inherit", stdout: "inherit", stderr: "inherit" })
  return await p.exited
}

const areas: [() => Promise<CommandModule>, string[]][] = [
  [
    sessions,
    [
      "ls",
      "list",
      "new",
      "adopt",
      "open",
      "send",
      "stop",
      "resume",
      "rm",
      "remove",
      "snooze",
      "done",
      "queue",
      "attach",
    ],
  ],
  [changes, ["diff", "turns", "rewind", "conflicts", "merge", "stack", "sync", "pr", "clean"]],
  [review, ["review", "switch", "handoff"]],
  [subagents, ["spawn", "wait", "result", "pull", "mcp"]],
  [projects, ["project", "projects", "init", "schedules", "scripts", "script", "pipelines", "run", "runs"]],
  [accounts, ["account", "accounts", "usage", "agents", "settings"]],
  [skills, ["skills", "plugins", "hooks"]],
  [system, ["daemon", "update", "doctor", "triage", "keys"]],
  [agent, ["agent"]],
  [font, ["font"]],
  [remote, ["serve", "pair", "devices", "hosts"]],
]
/** where each command's code is (aliases included). */
const COMMANDS = new Map(areas.flatMap(([load, names]) => names.map((n) => [n, load] as const)))

async function main(argv: string[]): Promise<number> {
  // runs inside an ACP session's terminal; its arguments belong to the agent command, unparsed.
  if (argv[0] === "acp-bridge") return (await import("./acp-bridge.ts")).acpBridge(argv.slice(1))
  const { positionals, flags } = parseArgs(argv, VALUE_FLAGS)
  const json = Boolean(flags.json)
  const [cmd, ...rest] = positionals
  // --host: every connection this command makes goes to that paired machine instead of this one's daemon.
  const host = flags.host
  if (host !== undefined) {
    if (typeof host !== "string") throw new ArcoError("missing_argument", "--host needs a name.", "arco hosts")
    if (cmd && LOCAL_ONLY.has(cmd))
      throw new ArcoError("invalid_arguments", `arco ${cmd} works on this machine; run it on the other one.`)
    process.env.ARCO_HOST = host
  }

  if (flags.help || flags.h || cmd === "help") {
    process.stdout.write(HELP + "\n")
    return 0
  }
  if (flags.version || flags.v) {
    // as the commands print a result: indented on a terminal.
    process.stdout.write(
      (json ? JSON.stringify({ version: VERSION }, null, process.stdout.isTTY ? 2 : 0) : VERSION) + "\n",
    )
    return 0
  }
  // agents run this on every prompt and turn; main.ts sends it straight to hook.ts, this is for
  // the same command with its flags first.
  if (cmd === "hook") return runHook(argv)
  if (!cmd) {
    const { runTui } = await import("@arco/tui")
    const r = await runTui({ cwd: process.cwd() })
    return r.restart ? relaunch(argv) : 0
  }

  const mod = await COMMANDS.get(cmd)?.()
  // a few make their own connection, or need none (the daemon's own commands, attach, mcp).
  const own = mod?.offline[cmd]
  if (own) return own({ rest, flags, json, cmd, argv })
  const command = mod?.commands[cmd]
  if (!command) throw new ArcoError("unknown_command", `Unknown command ${cmd}.`, "arco --help")
  const c = await ArcoClient.connect({ client: "cli" })
  try {
    return await command({ c, rest, flags, json, cmd, argv })
  } finally {
    c.close()
  }
}

/** commands about this machine itself, which --host can't send elsewhere. */
const LOCAL_ONLY = new Set(["daemon", "update", "hosts", "keys", "font", "hook", "acp-bridge"])

const USAGE_REASONS = new Set(["missing_argument", "invalid_arguments", "unknown_command", "unknown_option"])

main(process.argv.slice(2)).then(
  (code) => {
    // main() resolves only when the command is finished (attach and the TUI resolve on detach/quit;
    // `daemon run` never resolves), so exiting here never cuts anything short. it exits once what
    // was printed has been handed on (a command can leave a timer or socket behind), or after a
    // moment if stdout never says so.
    process.exitCode = code
    process.stdout.write("", () => process.exit(code))
    setTimeout(() => process.exit(code), 500).unref()
  },
  (e) => {
    const json = process.argv.includes("--json")
    const reason = e instanceof ArcoError ? e.reason : "internal_error"
    let message = e?.message ?? String(e)
    let next = e instanceof ArcoError ? e.next : undefined
    // a daemon started by an older arco keeps running it, and doesn't know newer requests.
    if (reason === "unknown_method") {
      message +=
        ": the running daemon is from an older arco. Restart it to run this one: its agents continue where they were if it saved them to, otherwise they wait to be resumed"
      next ??= "arco daemon restart"
    }
    if (json) process.stderr.write(JSON.stringify({ status: "error", reason, message, next: next ?? null }) + "\n")
    else process.stderr.write(`✗ ${message}${next ? `\n\n    ${next}` : ""}\n`)
    process.exit(USAGE_REASONS.has(reason) ? 2 : 1)
  },
)
