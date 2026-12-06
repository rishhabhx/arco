/**
 * arco doctor: probes that run inside the daemon, so they see exactly what agents will see.
 * each check says ok, warn (works, but something is missing), fail (arco can't do its job), or
 * info, and gives one command that fixes it when there is one.
 */
import os from "node:os"
import path from "node:path"
import { accessSync, constants, existsSync } from "node:fs"
import { ADAPTERS, codexTrusts, detectAgents, resolveArgv } from "../agents/adapters.ts"
import { watchRoots } from "../accounts/accounts.ts"
import { GATEWAYS, loadGatewayKey } from "../accounts/gateways.ts"
import { loadRepoConfig, loadUserConfig } from "./config.ts"
import * as G from "../git/git.ts"
import { hookStatus } from "../agents/hooks.ts"
import { resolvePipeline } from "../coordination/pipeline.ts"
import { hookCommand, selfCommand } from "./paths.ts"
import { terminalCommand } from "./launcher.ts"
import { Mirror, ptyBackend, PtyProcess } from "../terminal/pty.ts"
import { conptyStatus } from "../terminal/conpty.ts"
import type { AccountInfo, AgentKind } from "../types.ts"
import { antigravitySetupStatus } from "../agents/antigravity.ts"
import { grokSetupStatus } from "../agents/grok.ts"
import { codexHome, codexHooksTrust } from "../agents/codexhooks.ts"
import { projectReadiness } from "../skills/projectsetup.ts"
import { agentVersions } from "../agents/agentupdates.ts"
import { capture } from "./capture.ts"

export type CheckStatus = "ok" | "warn" | "fail" | "info"

export interface Check {
  id: string
  label: string
  status: CheckStatus
  detail: string
  fix: string | null
}

async function run(argv: string[], ms = 10000): Promise<{ code: number | null; out: string }> {
  try {
    const r = await capture(argv, { timeoutMs: ms })
    return { code: r.code, out: (r.out || r.err).trim() }
  } catch (e) {
    return { code: null, out: (e as Error).message }
  }
}

/** a real round trip through the PTY sessions use: what every agent session depends on. */
async function ptyProbe(): Promise<Check> {
  const label = "terminal (PTY)"
  if (ptyBackend() === "windows-console" && typeof (Bun as any).Terminal !== "function") {
    return { id: "pty", label, status: "fail", detail: "this Bun has no PTY support", fix: "bun upgrade" }
  }
  const argv =
    process.platform === "win32" ? ["cmd.exe", "/d", "/c", "echo arco-pty-ok"] : ["/bin/sh", "-c", "echo arco-pty-ok"]
  const mirror = new Mirror(80, 10)
  const decoder = new TextDecoder()
  let seen = ""
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await new Promise<void>((resolve) => {
      const p = new PtyProcess(mirror, {
        argv,
        cwd: os.homedir(),
        env: {},
        cols: 80,
        rows: 10,
        onData: (d) => void (seen += decoder.decode(d, { stream: true })),
        onExit: () => resolve(),
      })
      timer = setTimeout(() => p.kill(true), 5000)
    })
    await mirror.snapshot(0)
  } catch (e) {
    return { id: "pty", label, status: "fail", detail: (e as Error).message, fix: null }
  } finally {
    clearTimeout(timer)
  }
  const screen = mirror.screenText()
  mirror.dispose()
  if (!seen.includes("arco-pty-ok")) {
    const why = /\[arco\] (could not start .*)/.exec(screen)?.[1]?.trim()
    return {
      id: "pty",
      label,
      status: "fail",
      detail: why ?? "a test process produced no output through the PTY",
      fix: null,
    }
  }
  const backend = ptyBackend()
  if (backend === "posix")
    return { id: "pty", label, status: "ok", detail: "a test process ran and its output came back", fix: null }
  const status = conptyStatus()
  if (backend === "conpty")
    return { id: "pty", label, status: "ok", detail: `a test process ran on ${status.detail}`, fix: null }
  // Windows' built-in console answers and swallows terminal queries itself.
  const compiled = Bun.isStandaloneExecutable
  return {
    id: "pty",
    label,
    status: "warn",
    detail:
      `sessions run on Windows' built-in console, so agents can't learn your terminal's colours (${status.detail})` +
      (compiled ? "; reinstall arco, then run arco daemon stop" : "; after fetching it, run arco daemon stop"),
    fix: compiled ? null : "bun run fetch-conpty",
  }
}

/** whether the colours agents ask for are known (an attached terminal or the dashboard reports them). */
function colorsCheck(known: boolean): Check | null {
  if (ptyBackend() !== "conpty") return null
  return {
    id: "colors",
    label: "terminal colours",
    status: "info",
    detail: known
      ? "known: agents that ask for your terminal's colours get them"
      : "not known yet: open the dashboard (arco) or attach a session in your terminal and they're picked up",
    fix: null,
  }
}

export async function runDoctor(opts: {
  cwd: string
  accounts: AccountInfo[]
  colorsKnown?: boolean
}): Promise<Check[]> {
  const checks: Check[] = []
  const add = (c: Check) => checks.push(c)

  // git: merge-tree --write-tree (conflict prediction, merge) needs 2.38.
  const gv = await run(["git", "--version"])
  const m = gv.out.match(/(\d+)\.(\d+)/)
  if (gv.code !== 0 || !m) add({ id: "git", label: "git", status: "fail", detail: "git was not found", fix: null })
  else {
    const ok = Number(m[1]) > 2 || (Number(m[1]) === 2 && Number(m[2]) >= 38)
    add({
      id: "git",
      label: "git",
      status: ok ? "ok" : "fail",
      detail: ok ? gv.out : `${gv.out}: conflict prediction and merge need git 2.38 or newer`,
      fix: null,
    })
  }

  add(await ptyProbe())
  const colors = colorsCheck(Boolean(opts.colorsKnown))
  if (colors) add(colors)

  // agents and their versions.
  const agents = await detectAgents()
  let anyAgent = false
  for (const kind of ["claude", "codex", "opencode", "antigravity", "grok", "fx"] as AgentKind[]) {
    const a = agents[kind]
    const label = ADAPTERS[kind].label
    if (!a.installed) {
      add({ id: `agent:${kind}`, label, status: "info", detail: "not installed", fix: null })
      continue
    }
    anyAgent = true
    let argv: string[]
    try {
      argv = resolveArgv([ADAPTERS[kind].binary, "--version"])
    } catch (e) {
      add({ id: `agent:${kind}`, label, status: "fail", detail: (e as Error).message, fix: null })
      continue
    }
    const v = await run(argv, 15000)
    const version = v.out.split("\n")[0]?.trim() ?? ""
    add({
      id: `agent:${kind}`,
      label,
      status: v.code === 0 ? "ok" : "warn",
      detail:
        v.code === 0 ? `${version} (${a.path})` : `found at ${a.path} but --version failed: ${version.slice(0, 120)}`,
      fix: null,
    })
  }
  if (!anyAgent)
    add({
      id: "agents",
      label: "agents",
      status: "fail",
      detail: "no coding agent found on PATH",
      fix: "npm install -g @anthropic-ai/claude-code",
    })
  // agents with a newer release (from the npm registry; unknown offline, and then not said).
  for (const v of await agentVersions()) {
    if (!v.outdated) continue
    const owned = v.owner !== "manual"
    add({
      id: `update:${v.agent}`,
      label: `${ADAPTERS[v.agent].label} update`,
      status: "warn",
      detail: `${v.installed} installed; ${v.latest} is out${owned ? "" : ` (installed outside npm, bun and pnpm: update it the way you installed it)`}`,
      fix: owned ? `arco agents update ${v.agent}` : v.update,
    })
  }

  // agy and grok read hooks and MCP servers from their own config files only; arco keeps an entry there.
  const globalSetups = [
    { kind: "antigravity" as const, status: antigravitySetupStatus, hooksFile: "hooks.json" },
    { kind: "grok" as const, status: grokSetupStatus, hooksFile: "arco.json" },
  ]
  for (const g of globalSetups) {
    if (!agents[g.kind].installed) continue
    const label = ADAPTERS[g.kind].label
    // grok's are there only while arco runs it: with a hook of the user's, grok asks for folder trust nearly everywhere.
    const missing =
      g.kind === "grok"
        ? `none now; each ${label} session arco starts adds it, and the last one to end removes it`
        : `no arco entry yet; the first ${label} session adds it`
    const words = {
      installed: "arco's entry is in place",
      stale: `arco's entry runs another arco; the next ${label} session updates it`,
      missing,
    }
    for (const f of g.status(selfCommand(), hookCommand())) {
      add({
        id: `${g.kind}:${path.basename(f.file)}`,
        label: `${label} ${path.basename(f.file)}`,
        status: f.state === "invalid" ? "warn" : f.state === "installed" ? "ok" : "info",
        detail:
          f.state === "invalid"
            ? `${f.error} Sessions run without ${path.basename(f.file) === g.hooksFile ? "status from hooks" : "the arco tools"}.`
            : `${words[f.state]} (${f.file})`,
        fix: null,
      })
    }
  }

  // accounts with their own profile folders.
  for (const a of opts.accounts.filter((x) => x.profileDir)) {
    const ok = existsSync(a.profileDir!)
    if (ok && a.gateway) {
      // whether it has a key, not whether the gateway takes it (account ls --refresh asks that).
      const key = await loadGatewayKey(a)
      const via = GATEWAYS[a.gateway].label
      add({
        id: `account:${a.id}`,
        label: `account ${a.id}`,
        status: key ? "ok" : "warn",
        detail: key
          ? `runs through ${via}; its key is in ${key.store === "keychain" ? "the system's credential store" : "its profile folder"}`
          : `runs through ${via} but has no key yet`,
        fix: key ? null : `arco account key ${a.id}`,
      })
      continue
    }
    add({
      id: `account:${a.id}`,
      label: `account ${a.id}`,
      status: ok ? "ok" : "fail",
      detail: ok ? a.profileDir! : `profile folder ${a.profileDir} is missing`,
      fix: ok ? null : `arco account login ${a.id}`,
    })
  }

  // where outside agents' records are read from.
  const roots = watchRoots({ listAccounts: () => opts.accounts })
  const watch = loadUserConfig().watch
  const present = roots.filter((r) => existsSync(r.dir))
  add({
    id: "records",
    label: "agent records",
    status: watch.enabled ? "info" : "warn",
    detail: watch.enabled
      ? `${present.length} of ${roots.length} record folders exist (${present.map((r) => r.accountId).join(", ") || "none"})`
      : "watching is off (watch.enabled = false): agents started outside arco aren't shown",
    fix: null,
  })

  // global hooks for Claude Code sessions started elsewhere.
  for (const a of opts.accounts.filter((x) => x.provider === "claude" && agents.claude.installed)) {
    const h = hookStatus(a, hookCommand())
    add({
      id: `hooks:${a.id}`,
      label: `hooks ${a.id}`,
      status: h.error ? "warn" : h.installed.length && !h.stale.length ? "ok" : "info",
      detail:
        h.error ??
        (h.installed.length
          ? h.stale.length
            ? "installed, but they run a different arco"
            : "installed"
          : "not installed: outside sessions' status comes from their records only"),
      fix: h.error ? null : !h.installed.length || h.stale.length ? "arco hooks install" : null,
    })
  }

  // Codex's own hooks in arco's Codex sessions: given only where the account trusts them.
  for (const a of opts.accounts.filter((x) => x.provider === "codex" && agents.codex.installed)) {
    const t = codexHooksTrust(codexHome(a.profileDir), hookCommand())
    const words = {
      trusted: "trusted: arco's Codex sessions report exact status",
      untrusted: "not trusted yet: arco follows Codex's turn ends and records",
      changed: "trusted as they were before (another arco or path): review them again",
      disabled: "turned off in Codex's /hooks: arco follows Codex's turn ends and records",
    }
    add({
      id: `codexhooks:${a.id}`,
      label: `hooks ${a.id}`,
      status: t.error ? "warn" : t.state === "trusted" ? "ok" : "info",
      detail: t.error ?? words[t.state],
      fix:
        t.error || t.state === "trusted" || t.state === "disabled"
          ? null
          : `arco hooks install --agent codex${a.id === "codex:default" ? "" : ` --account ${a.id}`}`,
    })
  }

  // this repository.
  const repo = await G.mainRepoRoot(opts.cwd)
  if (!repo)
    add({
      id: "repo",
      label: "repository",
      status: "info",
      detail: `${opts.cwd} is not in a git repository; agents run in place there`,
      fix: null,
    })
  else {
    let cfgOk = true
    try {
      const cfg = loadRepoConfig(repo)
      for (const name of Object.keys(cfg.pipelines ?? {})) {
        try {
          resolvePipeline(name, cfg.pipelines)
        } catch (e) {
          cfgOk = false
          add({
            id: `pipeline:${name}`,
            label: `pipeline ${name}`,
            status: "fail",
            detail: (e as Error).message,
            fix: null,
          })
        }
      }
      const location = cfg.worktree.location ?? loadUserConfig().worktree.location
      const base = G.worktreeBase(repo, location)
      let writable = true
      try {
        // check the nearest folder that exists; the doctor itself creates nothing.
        let dir = base
        while (!existsSync(dir) && path.dirname(dir) !== dir) dir = path.dirname(dir)
        accessSync(dir, constants.W_OK)
      } catch {
        writable = false
      }
      add({
        id: "worktrees",
        label: "worktrees",
        status: writable ? "ok" : "fail",
        detail: writable ? `new worktrees go to ${base}` : `can't write to ${base}`,
        fix: null,
      })
    } catch (e) {
      cfgOk = false
      add({ id: "config", label: "arco.toml", status: "fail", detail: (e as Error).message, fix: null })
    }
    if (cfgOk) add({ id: "repo", label: "repository", status: "ok", detail: repo, fix: null })
    // what agents find in this checkout: instructions, skills, MCP servers.
    const checkout = (await G.worktreeRoot(opts.cwd)) ?? repo
    const tracked = await G.git(["ls-files", "--", ".agents/skills"], { cwd: checkout, allowFail: true })
    const committed = new Set(tracked.stdout.split(/\r?\n/).filter(Boolean))
    for (const r of projectReadiness(checkout, committed)) add(r)
    if (agents.codex.installed) {
      const codex = opts.accounts.find((a) => a.id === "codex:default")
      const trusted = codexTrusts(codex?.profileDir ?? null, repo)
      add({
        id: "codex-trust",
        label: "Codex trust",
        status: "info",
        detail: trusted
          ? "this repository is trusted in Codex, so its worktrees are too"
          : "this repository isn't trusted in Codex yet: each new worktree will ask (the dashboard shows it as needing folder trust)",
        fix: null,
      })
    }
  }

  // opening sessions in their own terminal window.
  try {
    const t = terminalCommand("doctor", "arco", opts.cwd)
    add({ id: "terminal", label: "arco open", status: "ok", detail: `opens sessions with ${t.terminal}`, fix: null })
  } catch (e) {
    add({ id: "terminal", label: "arco open", status: "warn", detail: (e as Error).message, fix: null })
  }
  return checks
}
