/** commands for arco itself: the daemon, updates, the doctor and triage. */
import { ArcoClient, isDaemonRunning, stopDaemon, atWork, restartDaemon, type DaemonRestart } from "@arco/core/client"
import { ArcoError } from "@arco/core/protocol"
import { paths } from "@arco/core/platform/paths"
import { type SessionInfo, AGENT_KINDS, type AgentKind } from "@arco/core/types"
import { CHANNELS, checkUpdate, updateArco } from "@arco/core/platform/update"
import { progressText, type DownloadProgress } from "@arco/core/platform/download"
import { loadUserConfig } from "@arco/core/platform/config"
import { attach } from "../attach.ts"
import { flagText, out, triagePrompt, agentTable, restartText, boxTable } from "./shared.ts"
import type { Ctx, OfflineCtx, CommandModule } from "./shared.ts"

/** arco daemon */
async function daemonCommand({ rest, json }: OfflineCtx): Promise<number> {
  const sub = rest[0] ?? "status"
  if (sub === "run") {
    const { runDaemon } = await import("@arco/core/daemon")
    await runDaemon()
    return await new Promise<number>(() => {})
  }
  if (sub === "start") {
    const c = await ArcoClient.connect({ client: "cli" })
    const info = await c.request("daemon.info")
    c.close()
    out(json, info, () => `arco daemon running (pid ${info.pid})`)
    return 0
  }
  if (sub === "stop") {
    if (!(await isDaemonRunning())) {
      out(json, { running: false }, () => "arco daemon is not running")
      return 0
    }
    const { pid, exited, stopped } = await stopDaemon()
    if (!exited)
      throw new ArcoError(
        "daemon_still_running",
        `The arco daemon (pid ${pid}) was asked to stop but is still running.`,
      )
    const continues = loadUserConfig().sessions.continueAfterRestart !== false
    const one = stopped.length === 1
    out(json, { stopped: true, sessions: stopped, continueOnStart: continues }, () =>
      stopped.length
        ? [
            `arco daemon stopped, and with it ${one ? "this agent" : `these ${stopped.length} agents`}:`,
            agentTable(stopped),
            continues
              ? `${one ? "It continues" : "They continue"} where ${one ? "it was" : "they were"} when the daemon starts again (any arco command starts it).`
              : `Resume ${one ? "it" : "one"}: arco resume ${one ? stopped[0]!.id : "<id>"}`,
          ].join("\n")
        : "arco daemon stopped (no agents were running)",
    )
    return 0
  }
  if (sub === "restart") {
    const r = await restartDaemon()
    out(json, r, () => restartText(r))
    return 0
  }
  if (sub === "status") {
    if (!(await isDaemonRunning())) {
      out(json, { running: false }, () => "arco daemon is not running")
      return 0
    }
    const c = await ArcoClient.connect({ autostart: false })
    const info = await c.request("daemon.info")
    c.close()
    const awake = info.awake
      ? info.awake.held
        ? `held while agents work (${info.awake.how})`
        : info.awake.error
          ? `not held: ${info.awake.error}`
          : "not held (no agent at work)"
      : "unknown (an older daemon)"
    out(
      json,
      { running: true, ...info },
      () =>
        `running  pid ${info.pid}  sessions ${info.sessions} (${info.live} live)  clients ${info.clients}\nsocket   ${info.socket}\nhome     ${info.home}\nawake    ${awake}`,
    )
    return 0
  }
  throw new ArcoError("unknown_command", `Unknown command arco daemon ${sub}.`, "arco --help")
}

/** arco update */
async function selfUpdateCommand({ rest, flags, json }: OfflineCtx): Promise<number> {
  const spec = rest[0] ?? "latest"
  if (flags.check) {
    const r = await checkUpdate(CHANNELS.includes(spec as any) ? spec : "latest")
    out(json, r, () =>
      r.newer
        ? `arco ${r.current} · ${r.channel} is ${r.latest}\nUpdate: arco update${r.channel === "latest" ? "" : ` ${r.channel}`}`
        : `arco ${r.current} is up to date (${r.channel}: ${r.latest}).`,
    )
    return 0
  }
  // on a terminal, the download's progress is one line, written over as it goes; elsewhere, a line every tenth.
  let over = false
  const endLine = () => {
    if (over) process.stderr.write("\n")
    over = false
  }
  const progress = process.stderr.isTTY
    ? (p: DownloadProgress) => {
        process.stderr.write(`\r\x1b[2K${progressText(p)}`)
        over = true
      }
    : undefined
  const say = (line: string) => {
    endLine()
    process.stderr.write(line + "\n")
  }
  let r: Awaited<ReturnType<typeof updateArco>>
  try {
    r = await updateArco(spec, say, process.execPath, { progress })
  } finally {
    endLine()
  }
  // the daemon keeps running the version it started with. with no agent mid-turn it restarts on
  // the new one now, and its agents continue there; otherwise that's for the user to choose.
  let daemon: { version: string; atWork: number | null; restarted: DaemonRestart | null } | null = null
  if (r.updated) {
    const d = await ArcoClient.connect({ autostart: false, client: "cli", timeoutMs: 1500 }).catch(() => null)
    if (d) {
      const info = await d.request("daemon.info").catch(() => null)
      const sessions = await d.request("session.list", { external: false }).catch(() => null)
      d.close()
      if (info && info.version !== r.to) {
        const busy = sessions ? atWork(sessions).length : null
        daemon = { version: info.version, atWork: busy, restarted: busy === 0 ? await restartDaemon() : null }
      }
    }
  }
  const daemonText = () => {
    if (!daemon) return ""
    if (daemon.restarted) return "\n" + restartText(daemon.restarted)
    const n = daemon.atWork
    const why = n ? `, where ${n === 1 ? "an agent is" : `${n} agents are`} mid-turn` : ""
    return `\nThe daemon still runs ${daemon.version}${why}. Restart it when ${n === 1 ? "it finishes" : n ? "they finish" : "you're ready"}, or now (agents continue where they were): arco daemon restart`
  }
  out(json, { ...r, daemon }, () =>
    !r.updated ? `arco ${r.from} is up to date.` : `Updated arco ${r.from} → ${r.to}.` + daemonText(),
  )
  return 0
}

/** arco triage */
async function triageCommand({ c, rest, flags, json }: Ctx): Promise<number> {
  const what = rest.join(" ").trim()
  const agent = flagText(flags, "agent") as AgentKind | undefined
  if (agent !== undefined && !AGENT_KINDS.includes(agent))
    throw new ArcoError("invalid_arguments", `Unknown agent ${agent}. Use one of: ${AGENT_KINDS.join(", ")}.`)
  const s: SessionInfo = await c.request("session.create", {
    agent,
    model: flagText(flags, "model", "m"),
    taskType: "research",
    title: `triage: ${what || "what's wrong with arco"}`.slice(0, 80),
    prompt: triagePrompt(what),
    cwd: paths.home,
    worktree: false,
    cols: process.stdout.columns,
    rows: process.stdout.rows,
  })
  if (process.stdout.isTTY && !json) return attach(s.id)
  out(
    json,
    { session: s },
    () => `${s.id}  ${s.agent} is looking into it in ${paths.home}\n  attach: arco attach ${s.id}`,
  )
  return 0
}

/** arco doctor */
async function doctorCommand({ c, json }: Ctx): Promise<number> {
  const checks: { id: string; label: string; status: string; detail: string; fix: string | null }[] = await c.request(
    "doctor",
    { cwd: process.cwd() },
  )
  const info = await c.request("daemon.info")
  const failed = checks.filter((x) => x.status === "fail").length
  const report = {
    platform: `${process.platform} ${process.arch}`,
    bun: Bun.version,
    home: paths.home,
    daemon: info,
    checks,
    failed,
  }
  const glyph: Record<string, string> = { ok: "✓", warn: "!", fail: "✗", info: "·" }
  out(json, report, () =>
    [
      `arco ${info.version} · ${report.platform} · bun ${report.bun} · daemon pid ${info.pid} · home ${report.home}`,
      ...checks.map(
        (x) =>
          `${glyph[x.status] ?? "?"} ${x.label.padEnd(22)} ${x.detail}${x.fix ? `\n  ${"".padEnd(22)} fix: ${x.fix}` : ""}`,
      ),
      failed ? `\n${failed} check${failed > 1 ? "s" : ""} failed.` : "",
    ]
      .filter(Boolean)
      .join("\n"),
  )
  return failed ? 1 : 0
}

/** arco keys: the keys of arco's screens, as keybindings.json leaves them, and what's wrong in it. */
async function keysCommand({ json }: OfflineCtx): Promise<number> {
  const { KEY_COMMANDS, keybindingsFile, loadKeymap } = await import("@arco/core/platform/keybindings")
  const file = keybindingsFile()
  const km = loadKeymap(file)
  const where = { dashboard: "dashboard", chat: "writing in a chat", "chat.pick": "picking a message" }
  const rows = KEY_COMMANDS.map((k) => {
    const keys = km.keysOf(k.id)
    return { id: k.id, context: k.context, keys, moved: keys.join() !== k.keys.join(), default: k.keys, what: k.what }
  })
  out(json, { file, keys: rows, warnings: km.warnings }, () =>
    [
      boxTable(
        rows.map((r) => [where[r.context], r.id, `${r.keys.join(", ") || "(none)"}${r.moved ? " *" : ""}`, r.what]),
        ["where", "name", "keys", "what it does"],
      ),
      `${rows.some((r) => r.moved) ? "* moved in " : "Move any of them in "}${file}, e.g. { "session.merge": "M", "chat.find": "ctrl+g" } (null takes a key away).`,
      ...km.warnings.map((w) => `! ${w}`),
    ].join("\n"),
  )
  return km.warnings.length ? 1 : 0
}

export const commands: CommandModule["commands"] = { triage: triageCommand, doctor: doctorCommand }
export const offline: CommandModule["offline"] = { daemon: daemonCommand, update: selfUpdateCommand, keys: keysCommand }
