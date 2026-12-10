/**
 * `arco hook <agent> <event> [arg]`: what agents run on every prompt, turn and notification. it
 * loads only the daemon client, not the CLI, so the agent waits as little as possible. it must
 * stay silent on stdout (Claude adds hook stdout to its context), never exit non-zero, and never
 * start the daemon.
 */
import { ArcoClient } from "@arco/core/client"
import { HELPER_ENV } from "@arco/core/platform/paths"
import { parseArgs } from "./args.ts"

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return ""
  try {
    return await new Response(Bun.stdin.stream()).text()
  } catch {
    return ""
  }
}

/** argv as given to arco, `hook` included. always 0. */
export async function runHook(argv: string[]): Promise<number> {
  const { positionals, flags } = parseArgs(argv, [])
  const [agent, event, arg] = positionals.slice(positionals.indexOf("hook") + 1)
  const sessionId = process.env.ARCO_SESSION_ID
  if (!agent || !event) return 0
  // a run arco made for itself (naming a task) isn't a session to report.
  if (process.env[HELPER_ENV]) return 0
  // global hooks (`arco hooks install`) also fire inside arco's own sessions, which report through
  // their per-session hooks already.
  if (flags.external && sessionId) return 0
  // agy's and grok's hooks are global (arco's entries in their config): only arco's sessions report.
  if ((agent === "antigravity" || agent === "grok") && !sessionId) return 0
  const report = async () => {
    const raw = agent === "codex" && event === "notify" ? (arg ?? "") : await readStdin()
    let payload: unknown = {}
    try {
      payload = raw ? JSON.parse(raw) : {}
    } catch {
      payload = { raw: raw.slice(0, 2000) }
    }
    if (!sessionId && payload && typeof payload === "object") {
      const where =
        process.env.TERM_PROGRAM === "vscode"
          ? "VS Code"
          : process.env.CLAUDE_CODE_ENTRYPOINT?.includes("vscode")
            ? "VS Code"
            : undefined
      if (where) (payload as Record<string, unknown>).__where = where
    }
    // always this machine's daemon: the one that started the agent, never a paired host (ARCO_HOST).
    delete process.env.ARCO_HOST
    const c = await ArcoClient.connect({ autostart: false, client: "hook", timeoutMs: 1500 })
    try {
      await c.request("hook", { sessionId: sessionId ?? null, agent, event, payload })
    } finally {
      c.close()
    }
  }
  // a daemon that takes the connection but never answers, or input that never ends, must not hold
  // the agent up: past a few seconds the report is dropped (well inside the agents' hook timeouts).
  await Promise.race([report().catch(() => {}), Bun.sleep(5000)])
  return 0
}
