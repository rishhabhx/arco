/** sessions' processes: creating a session, starting its agent in a PTY, reading its screen, and its exit. */
import path from "node:path"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import type { Daemon } from "../daemon.ts"
import {
  type Runtime,
  type SetupStep,
  BLOCKERS,
  MOVED_SCREEN_MS,
  TURN_PROMPTS,
  log,
  shortId,
  queueOf,
} from "./shared.ts"
import { ensureDir, hookCommand, paths, selfCommand, socketPath } from "../platform/paths.ts"
import { ArcoError, encodeData } from "../protocol.ts"
import { PtyProcess } from "../terminal/pty.ts"
import { adapterFor, newAgentSessionId, resolveArgv } from "../agents/adapters.ts"
import { accountEnv, resolveAccount } from "../accounts/accounts.ts"
import * as G from "../git/git.ts"
import { loadRepoConfig, loadUserConfig } from "../platform/config.ts"
import { isTaskType, resolveTask, TASK_TYPES } from "../accounts/profiles.ts"
import { DEFAULT_ACP_COMMANDS } from "../agents/acp.ts"
import { roleOf } from "../coordination/subagents.ts"
import { gatewayEnv, GATEWAYS } from "../accounts/gateways.ts"
import type { CreateSessionParams, SessionInfo } from "../types.ts"
import { nextUp } from "./prs.ts"
import { onLimit } from "./limits.ts"
import { busyByAccount, limitedAccountIds, needKey } from "./accounts.ts"
import { launch, preparation } from "./queue.ts"
import { mcpFor } from "./subagents.ts"
import { cancelRetry, releaseGrokSetup } from "./hooks.ts"
import { checkReview } from "./review.ts"
import { autoName } from "./naming.ts"
import { untilReady } from "./restore.ts"
import { chatCapable, chatOf } from "./chat.ts"
import {
  chooseRepos,
  createTaskFolder,
  workspaceOf,
  workspaceRepos,
  type Workspace,
} from "../coordination/workspace.ts"
import { samePath } from "../coordination/projects.ts"
import { envFiles } from "../git/env.ts"

export async function createSession(
  d: Daemon,
  p: CreateSessionParams,
  opts: { argv?: string[]; meta?: Record<string, unknown> } = {},
): Promise<SessionInfo> {
  if (p.taskType !== undefined && !isTaskType(p.taskType)) {
    throw new ArcoError(
      "invalid_arguments",
      `Unknown task type ${p.taskType}; one of ${TASK_TYPES.map((t) => t.id).join(", ")}.`,
    )
  }
  // the task type's profile fills in what wasn't chosen explicitly.
  const task = resolveTask(p.taskType ?? null, {
    agent: p.agent,
    account: p.accountId,
    model: p.model,
    effort: p.effort,
  })
  const agent = task.agent
  const adapter = adapterFor(agent)
  const cwd = path.resolve(p.cwd)
  if (!existsSync(cwd)) throw new ArcoError("not_found", `Directory ${cwd} does not exist.`)
  const repoRoot = await G.mainRepoRoot(cwd)
  // a folder of several repositories: a task across those named (or its arco.toml's), in a folder of its own.
  const across =
    !repoRoot && p.worktree !== false && agent !== "shell" && p.transport !== "chat" && (p.kind ?? "task") === "task"
      ? chooseRepos(cwd, p.repos)
      : null
  if (p.repos?.length && !across)
    throw new ArcoError(
      "invalid_arguments",
      repoRoot
        ? `${cwd} is in a repository: --repos is for a folder of several.`
        : p.worktree === false
          ? "A task across repositories works in worktrees of them: drop --no-worktree."
          : `${cwd} holds no git repositories.`,
    )
  const wantWorktree = p.worktree ?? (repoRoot !== null && agent !== "shell")
  if (wantWorktree && !repoRoot && !across)
    throw new ArcoError(
      "not_a_repo",
      workspaceRepos(cwd).length
        ? `${cwd} holds several repositories: say which ones the task needs.`
        : `${cwd} is not inside a git repository, so arco can't create a worktree.`,
      workspaceRepos(cwd).length ? `arco new --repos ${workspaceRepos(cwd)[0]!.rel},…` : "git init",
    )

  // "auto" passes over accounts at their plan's limit.
  const avoid = task.account === "auto" ? limitedAccountIds(d) : []
  const account = resolveAccount(d.store, agent, task.account ?? null, busyByAccount(d), avoid)
  if (p.kind !== "login") needKey(d, account)
  let id = shortId()
  while (d.runtimes.has(id)) id = shortId()
  const title = (p.title || p.prompt?.split("\n")[0] || `${adapter.label} session`).slice(0, 80)
  const cols = p.cols ?? 120
  const rows = p.rows ?? 32

  let worktreePath = (await G.worktreeRoot(cwd)) ?? cwd
  let branch = repoRoot ? await G.currentBranch(worktreePath) : null
  let baseRef: string | null = p.baseRef ?? null
  // arco's own chat: the agent runs behind it, in its structured protocol (daemon/chat.ts).
  const chat = p.transport === "chat"
  if (chat && !chatCapable(agent))
    throw new ArcoError(
      "unsupported",
      `${adapter.label} can't run in arco's chat: it needs an ACP command ([acp.commands]).`,
    )
  // agents without hooks run over ACP unless asked otherwise: that's where exact status comes from.
  const acp = !chat && (p.transport === "acp" || (p.transport === undefined && adapter.defaultTransport === "acp"))
  if (acp && agent === "shell") throw new ArcoError("invalid_arguments", "A shell has no ACP mode.")
  const meta: Record<string, unknown> = { statusSource: chat ? "chat" : acp ? "hooks" : adapter.statusSource }
  if (chat) meta.transport = "chat"
  if (acp) Object.assign(meta, { transport: "acp", approve: p.approve === "auto" ? "auto" : "ask" })
  if (task.model) meta.model = task.model
  if (task.effort) meta.effort = task.effort
  if (p.taskType) meta.taskType = p.taskType
  if (p.pipeline) meta.pipeline = p.pipeline
  if (opts.meta) Object.assign(meta, opts.meta)
  const repoCfg = loadRepoConfig(repoRoot)
  if (across) {
    const t = await createTaskFolder({
      root: cwd,
      repos: across,
      slug: G.slugify(title),
      sessionId: id,
      baseRef: p.baseRef,
    })
    worktreePath = t.path
    branch = t.branch
    // one base for all, when they share it; each part has its own.
    baseRef = t.repos.every((r) => r.baseRef === t.repos[0]!.baseRef) ? t.repos[0]!.baseRef : null
    meta.ownsWorktree = true
    meta.workspace = { root: cwd, repos: t.repos } satisfies Workspace
    meta.copied = t.copied
  } else if (wantWorktree && repoRoot) {
    const location = repoCfg.worktree.location ?? loadUserConfig().worktree.location
    const wt = await G.createWorktree({
      repoRoot,
      slug: G.slugify(title),
      sessionId: id,
      baseRef: p.baseRef || repoCfg.worktree.base || undefined,
      location,
    })
    worktreePath = wt.path
    branch = wt.branch
    baseRef = wt.baseRef
    meta.ownsWorktree = true
    // where its branch started: what it made is what came after (arco clean's "merged").
    meta.startCommit = (await G.git(["rev-parse", "HEAD"], { cwd: wt.path, allowFail: true })).stdout.trim() || null
    meta.copied = G.copyIntoWorktree(repoRoot, wt.path, [
      ...repoCfg.worktree.copy,
      ...(repoCfg.worktree.env ? await envFiles(repoRoot) : []),
    ])
  } else if (repoRoot && !baseRef) {
    baseRef = branch
  } else if (workspaceOf({ meta })) {
    // going on with a task across several repositories (a hand-off): its branch, in each of them.
    branch = workspaceOf({ meta })!.repos[0]!.branch
  }

  const now = Date.now()
  const info: SessionInfo = {
    id,
    title,
    kind: p.kind ?? (agent === "shell" ? "shell" : "task"),
    agent,
    accountId: account?.id ?? null,
    repoPath: repoRoot,
    worktreePath,
    branch,
    baseRef,
    status: "starting",
    attention: null,
    done: false,
    agentSessionId: p.resumeAgentSessionId ?? null,
    pid: null,
    exitCode: null,
    prompt: p.resumeAgentSessionId ? null : (p.prompt ?? null),
    parentId: p.parentId ?? null,
    createdAt: now,
    updatedAt: now,
    lastActivityAt: null,
    attached: 0,
    cols,
    rows,
    meta,
  }
  d.store.insertSession(info)
  d.store.addEvent(id, "created", { agent, accountId: info.accountId, worktreePath, branch })
  const rt = d.newRuntime(info)
  rt.argvOverride = opts.argv ?? null
  d.runtimes.set(id, rt)
  d.emit("session.updated", d.view(rt))

  if (chat) {
    d.patch(rt, { status: "waiting" })
    if (p.prompt?.trim()) chatOf(d, rt).send(p.prompt)
    return d.view(rt)
  }
  launch(d, rt, { resume: Boolean(p.resumeAgentSessionId), ...preparation(info) })
  // named by a cheap model, when the user asked for that, and it was given a task but no title.
  if (
    d.config().naming.auto &&
    info.kind === "task" &&
    p.prompt &&
    !p.title &&
    info.meta.ownsWorktree &&
    agent !== "shell"
  )
    void autoName(d, rt)
  return d.view(rt)
}

/** runs the first setup command; the agent starts once the last one is done (onExit). */
export function runSetup(d: Daemon, rt: Runtime, steps: SetupStep[]) {
  const [step, ...rest] = steps
  if (!step) return spawnAgent(d, rt, false)
  rt.phase = "setup"
  rt.setupRest = rest
  const where = samePath(step.cwd, rt.info.worktreePath) ? "" : ` in ${path.relative(rt.info.worktreePath, step.cwd)}`
  rt.mirror.write(`\x1b[2m[arco] setup${where}: ${step.command}\x1b[0m\r\n`)
  const argv = process.platform === "win32" ? ["cmd.exe", "/d", "/c", step.command] : ["/bin/sh", "-lc", step.command]
  startPty(d, rt, argv, {}, step.cwd)
  d.setMeta(rt, { phase: "setup" })
}

export function spawnAgent(d: Daemon, rt: Runtime, resume: boolean) {
  // a chat has no terminal: its agent starts with its next message (daemon/chat.ts).
  if (rt.info.meta.transport === "chat") {
    d.patch(rt, { status: "waiting", attention: null, pid: null })
    return
  }
  const info = rt.info
  const adapter = adapterFor(info.agent)
  const account = info.accountId ? d.store.getAccount(info.accountId) : null
  const sessionDir = ensureDir(paths.sessionDir(info.id))
  const acp = info.meta.transport === "acp"
  // over ACP the agent picks the session id and reports it when the session starts.
  const assignId = !resume && !rt.argvOverride && !acp && adapter.preassignsId ? newAgentSessionId(info.agent) : null
  let argv: string[]
  let env: Record<string, string> = {}
  let notes: string[] = []
  if (rt.argvOverride) argv = rt.argvOverride
  else if (acp) {
    const command = loadUserConfig().acp?.commands?.[info.agent] ?? DEFAULT_ACP_COMMANDS[info.agent]
    if (!command?.length) {
      d.patch(
        rt,
        {
          status: "failed",
          meta: { ...info.meta, error: `No ACP command for ${info.agent}; set [acp.commands] in config.toml.` },
        },
        "spawn_failed",
      )
      return
    }
    const model = typeof info.meta.model === "string" ? info.meta.model : null
    const mcp = mcpFor(info)
    argv = [
      ...selfCommand(),
      "acp-bridge",
      "--approve",
      info.meta.approve === "auto" ? "auto" : "ask",
      ...(model ? ["--model", model] : []),
      ...(mcp ? ["--mcp", JSON.stringify({ command: mcp.argv[0], args: mcp.argv.slice(1), env: mcp.env })] : []),
      ...(roleOf(info) === "research" ? ["--deny-edits"] : []),
      ...(resume && info.agentSessionId ? ["--resume", info.agentSessionId] : []),
      ...(!resume && info.prompt ? ["--prompt", info.prompt] : []),
      "--",
      ...command,
    ]
  } else {
    const spec = adapter.launch({
      sessionId: info.id,
      sessionDir,
      cwd: info.worktreePath,
      prompt: info.prompt,
      resumeId: resume ? info.agentSessionId : null,
      newAgentSessionId: assignId,
      account,
      selfArgv: selfCommand(),
      hookArgv: hookCommand(),
      model: typeof info.meta.model === "string" ? info.meta.model : null,
      effort: typeof info.meta.effort === "string" ? info.meta.effort : null,
      repoPath: info.repoPath,
      addDirs: workspaceOf(info) ? [workspaceOf(info)!.root] : [],
      role: roleOf(info),
      mcp: mcpFor(info),
    })
    for (const f of spec.files) {
      mkdirSync(path.dirname(f.path), { recursive: true })
      writeFileSync(f.path, f.content)
    }
    argv = spec.argv
    env = spec.env
    notes = spec.notes ?? []
  }
  rt.phase = "agent"
  rt.stopRequested = false
  rt.resumed = resume
  rt.heardFromAgent = false
  rt.codexHooks = false
  rt.spawnedAt = Date.now()
  let viaGateway: Record<string, string> = {}
  if (account?.gateway && !rt.argvOverride) {
    const key = d.gatewayKeys.get(account.id)
    if (!key) {
      const error = `${account.id} runs through ${GATEWAYS[account.gateway].label} and has no key: arco account key ${account.id}`
      d.patch(rt, { status: "failed", meta: { ...info.meta, error } }, "spawn_failed")
      return
    }
    if (acp && account.provider === "codex") {
      d.patch(
        rt,
        {
          status: "failed",
          meta: { ...info.meta, error: "A Codex gateway account runs in Codex's terminal UI, not over ACP." },
        },
        "spawn_failed",
      )
      return
    }
    viaGateway = gatewayEnv(account, key)
  }
  for (const n of notes) rt.mirror.write(`\x1b[2m[arco] ${n}\x1b[0m\r\n`)
  const ok = startPty(d, rt, argv, { ...accountEnv(account), ...viaGateway, ...env })
  // turn 0: the files as the agent found them.
  if (ok && typeof rt.info.meta.lastTurn !== "number") void d.checkpoint(rt)
  // resumed with messages queued while it was stopped: the next goes in once it's ready.
  if (ok && resume && queueOf(info).length) {
    void untilReady(d, rt).then((ready) => {
      if (ready) void nextUp(d, rt)
    })
  }
  if (ok) {
    const p: Partial<SessionInfo> = {
      status: "starting",
      attention: null,
      exitCode: null,
      meta: { ...info.meta, phase: null, notContinued: null },
    }
    if (assignId) p.agentSessionId = assignId
    d.patch(rt, p, resume ? "resumed" : "started")
  }
}

export function startPty(
  d: Daemon,
  rt: Runtime,
  argv: string[],
  env: Record<string, string>,
  cwd = rt.info.worktreePath,
): boolean {
  let resolved: string[]
  try {
    resolved = resolveArgv(argv)
  } catch (e) {
    rt.mirror.write(`\r\n\x1b[31m[arco] ${(e as Error).message}\x1b[0m\r\n`)
    d.patch(rt, { status: "failed", meta: { ...rt.info.meta, error: (e as Error).message } }, "spawn_failed")
    return false
  }
  const info = rt.info
  let pty: PtyProcess
  try {
    pty = rt.pty = new PtyProcess(rt.mirror, {
      argv: resolved,
      cwd,
      env: { ...env, ARCO_SESSION_ID: info.id, ARCO_SOCKET: socketPath(), ARCO_HOME: paths.home },
      cols: info.cols,
      rows: info.rows,
      logFile: path.join(ensureDir(paths.sessionDir(info.id)), "output.log"),
      colors: () => d.colors,
      onData: (data) => onOutput(d, rt, data),
      onExit: (code) => onExit(d, rt, code),
    })
  } catch (e) {
    rt.mirror.write(`\r\n\x1b[31m[arco] could not start ${resolved[0]}: ${(e as Error).message}\x1b[0m\r\n`)
    d.patch(rt, { status: "failed" }, "spawn_failed")
    return false
  }
  pty.started.then(
    (pid) => {
      if (rt.pty === pty) d.patch(rt, { pid })
      log(`session ${info.id}: started pid ${pid}: ${resolved.join(" ")}`)
    },
    (e) => log(`session ${info.id}: could not start ${resolved.join(" ")}: ${(e as Error).message}`),
  )
  return true
}

export function onOutput(d: Daemon, rt: Runtime, data: Uint8Array) {
  if (rt.pty && !rt.pty.answersQueries) rt.replyGate.noteOutput(data)
  for (const ch of rt.channels) {
    if (ch.pending) ch.pending.push(data)
    else if (!ch.conn.socket.destroyed) ch.conn.socket.write(encodeData(ch.id, data))
  }
  rt.info.lastActivityAt = Date.now()
  rt.activityDirty = true
  if (rt.phase !== "agent") return

  const source = rt.info.meta.transport === "acp" ? "hooks" : adapterFor(rt.info.agent).statusSource
  scheduleProbe(d, rt)
  if (rt.info.status === "starting") {
    // first sign of life. agents with hooks say when they start working, so they stay "starting"
    // until they do (a dialog may be up first); a fallback covers hooks that never arrive.
    if (source === "none") d.patch(rt, { status: "waiting" })
    else if (source === "notify") d.patch(rt, { status: rt.info.prompt && !rt.resumed ? "working" : "waiting" })
    else if (source === "hooks" && rt.resumed) d.patch(rt, { status: "waiting" })
    else if (source === "hooks" && !rt.idleTimer) {
      rt.idleTimer = setTimeout(() => {
        rt.idleTimer = null
        if (rt.info.status === "starting" && !rt.heardFromAgent && rt.pty)
          d.patch(rt, { status: rt.info.prompt ? "working" : "waiting" })
      }, 30_000)
    }
  }
  if (source === "activity" && !rt.recordsStatus) {
    if (rt.info.status !== "working") d.patch(rt, { status: "working" })
    if (rt.idleTimer) clearTimeout(rt.idleTimer)
    rt.idleTimer = setTimeout(() => {
      if (rt.info.status === "working" && rt.pty && !rt.pty.exited) d.patch(rt, { status: "waiting" })
    }, 2500)
  }
}

export function scheduleProbe(d: Daemon, rt: Runtime) {
  if (rt.probeTimer || rt.phase !== "agent") return
  const turn =
    rt.turnPrompt ||
    (rt.info.status === "working" && TURN_PROMPTS.some((p) => p.agent === rt.info.agent && !p.reported))
  if (rt.heardFromAgent && !rt.info.meta.blocker && !turn) return
  if (Date.now() - rt.spawnedAt > 180_000 && !rt.info.meta.blocker && !turn) return
  const wait = Math.max(400, 900 - (Date.now() - rt.lastProbeAt))
  rt.probeTimer = setTimeout(() => {
    rt.probeTimer = null
    rt.lastProbeAt = Date.now()
    void probeScreen(d, rt).catch(() => {})
  }, wait)
}

export async function probeScreen(d: Daemon, rt: Runtime) {
  if (!rt.pty || rt.pty.exited) return
  await rt.mirror.snapshot(0)
  const text = rt.mirror.screenText()
  // just moved to another account or model: the resumed conversation can still show the limit it moved away from
  // (its hooks and records say when a new one is hit).
  const moved = Date.now() - Number(rt.info.meta.movedAt ?? 0) < MOVED_SCREEN_MS
  const hit = BLOCKERS.find(
    (b) => (b.agent === "*" || b.agent === rt.info.agent) && b.re.test(text) && !(moved && b.what === "usage limit"),
  )
  const current = rt.info.meta.blocker as string | null | undefined
  if (hit && current !== hit.what) {
    d.patch(rt, { status: "waiting", attention: "input", meta: { ...rt.info.meta, blocker: hit.what } }, "blocked")
    if (hit.what === "usage limit") onLimit(d, rt, [text])
  } else if (!hit && current && !rt.info.meta.blockerFrom) {
    // a blocker the agent's records or hooks reported isn't the screen's to lift.
    const status = rt.heardFromAgent ? rt.info.status : rt.info.prompt && !rt.resumed ? "working" : "waiting"
    d.patch(rt, { status, attention: null, meta: { ...rt.info.meta, blocker: null } }, "unblocked")
  }
  const turn = TURN_PROMPTS.find((p) => p.agent === rt.info.agent)
  // mid-turn: the agent has reported in, or it's working on the prompt it started with (Codex
  // with neither hooks nor records says nothing until its first turn ends).
  if (!turn || (!rt.heardFromAgent && rt.info.status !== "working")) return
  const asking = turn.re.test(text)
  // Codex's hooks, once they report, raise its prompts; the screen only says when one is gone (else
  // a report arriving after a quick answer would bring back a prompt that's no longer there).
  const hookRaises = rt.info.agent === "codex" && rt.codexHooks
  if (asking && rt.turnPrompt === "reported") {
    rt.turnPrompt = "shown"
    // a report the screen bears out (one held back as maybe late is raised now).
    if (rt.info.attention !== "permission") d.patch(rt, { status: "waiting", attention: "permission" }, "permission")
  } else if (asking && !rt.turnPrompt && rt.info.status === "working" && !hookRaises) {
    rt.turnPrompt = "shown"
    d.patch(rt, { status: "waiting", attention: "permission" }, "permission")
  } else if (!asking && rt.turnPrompt === "shown") {
    rt.turnPrompt = null
    rt.promptAnsweredAt = Date.now()
    if (rt.info.attention === "permission") d.patch(rt, { status: "working", attention: null }, "answered")
  }
}

export function onExit(d: Daemon, rt: Runtime, code: number) {
  rt.pty = null
  cancelRetry(rt)
  if (rt.probeTimer) clearTimeout(rt.probeTimer)
  rt.probeTimer = null
  if (rt.idleTimer) clearTimeout(rt.idleTimer)
  if (rt.restart) {
    // stopped to start again (a switch): attached views stay, and nothing has ended.
    const again = rt.restart
    rt.restart = null
    d.patch(rt, { pid: null })
    log(`session ${rt.info.id}: exited ${code} to restart`)
    again()
    return
  }
  if (rt.info.kind === "login" && rt.info.accountId) d.accountStatuses.delete(rt.info.accountId)
  if (rt.info.agent === "grok") releaseGrokSetup(d)
  if (rt.phase === "setup") {
    if (code === 0 && !rt.stopRequested) {
      if (rt.setupRest.length) return runSetup(d, rt, rt.setupRest)
      rt.mirror.write(`\x1b[2m[arco] setup finished\x1b[0m\r\n`)
      spawnAgent(d, rt, false)
      return
    }
    rt.setupRest = []
    rt.mirror.write(`\r\n\x1b[31m[arco] setup exited with ${code}\x1b[0m\r\n`)
  }
  // a daemon shutdown is not the user stopping this session: keep it resumable as "detached".
  const status = d.stopping ? "detached" : rt.stopRequested ? "stopped" : code === 0 ? "exited" : "failed"
  rt.mirror.write(`\r\n\x1b[0m\x1b[2m[arco] process exited (${code})\x1b[0m\r\n`)
  d.patch(rt, { status, exitCode: code, pid: null, attention: null }, "exited")
  for (const ch of rt.channels)
    d.send(ch.conn, {
      t: "evt",
      event: "session.exit",
      data: { id: rt.info.id, channel: ch.id, code, daemonStopping: d.stopping },
    })
  log(`session ${rt.info.id}: exited ${code}`)
  if (rt.info.kind === "review") checkReview(d, rt)
  if (!d.stopping) d.pipelines.onExit(rt.info.id, status)
}
