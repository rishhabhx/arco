/**
 * arco doctor: probes that run inside the daemon, so they see exactly what agents will see.
 * Each check says ok, warn (works, but something is missing), fail (arco can't do its job), or
 * info, and gives one command that fixes it when there is one.
 */
import path from "node:path"
import { accessSync, constants, existsSync } from "node:fs"
import { ADAPTERS, codexTrusts, detectAgents, resolveArgv } from "./adapters.ts"
import { watchRoots } from "./accounts.ts"
import { loadRepoConfig, loadUserConfig } from "./config.ts"
import * as G from "./git.ts"
import { hookStatus } from "./hooks.ts"
import { resolvePipeline } from "./pipeline.ts"
import { selfCommand } from "./paths.ts"
import { terminalCommand } from "./launcher.ts"
import type { AccountInfo, AgentKind } from "./types.ts"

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
    const p = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe", stdin: "ignore", windowsHide: true })
    const timer = setTimeout(() => p.kill(), ms)
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
    clearTimeout(timer)
    return { code, out: (out || err).trim() }
  } catch (e) {
    return { code: null, out: (e as Error).message }
  }
}

/** A real PTY round trip: what every agent session depends on. */
async function ptyProbe(): Promise<Check> {
  const label = "terminal (PTY)"
  if (typeof (Bun as any).Terminal !== "function" && process.platform === "win32") {
    return { id: "pty", label, status: "fail", detail: "this Bun has no PTY support", fix: "bun upgrade" }
  }
  const argv = process.platform === "win32" ? ["cmd.exe", "/d", "/c", "echo arco-pty-ok"] : ["/bin/sh", "-c", "echo arco-pty-ok"]
  let seen = ""
  try {
    const p = Bun.spawn(argv, { terminal: { cols: 80, rows: 10, data: (_t: unknown, d: Uint8Array) => (seen += new TextDecoder().decode(d)) } } as any)
    const timer = setTimeout(() => p.kill(), 5000)
    await p.exited
    clearTimeout(timer)
    await Bun.sleep(100)
  } catch (e) {
    return { id: "pty", label, status: "fail", detail: (e as Error).message, fix: null }
  }
  return seen.includes("arco-pty-ok")
    ? { id: "pty", label, status: "ok", detail: "a test process ran and its output came back", fix: null }
    : { id: "pty", label, status: "fail", detail: "a test process produced no output through the PTY", fix: null }
}

export async function runDoctor(opts: { cwd: string; accounts: AccountInfo[] }): Promise<Check[]> {
  const checks: Check[] = []
  const add = (c: Check) => checks.push(c)

  // git: merge-tree --write-tree (conflict prediction, merge) needs 2.38.
  const gv = await run(["git", "--version"])
  const m = gv.out.match(/(\d+)\.(\d+)/)
  if (gv.code !== 0 || !m) add({ id: "git", label: "git", status: "fail", detail: "git was not found", fix: null })
  else {
    const ok = Number(m[1]) > 2 || (Number(m[1]) === 2 && Number(m[2]) >= 38)
    add({ id: "git", label: "git", status: ok ? "ok" : "fail", detail: ok ? gv.out : `${gv.out}: conflict prediction and merge need git 2.38 or newer`, fix: null })
  }

  add(await ptyProbe())

  // Agents and their versions.
  const agents = await detectAgents()
  let anyAgent = false
  for (const kind of ["claude", "codex", "opencode"] as AgentKind[]) {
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
      detail: v.code === 0 ? `${version} (${a.path})` : `found at ${a.path} but --version failed: ${version.slice(0, 120)}`,
      fix: null,
    })
  }
  if (!anyAgent) add({ id: "agents", label: "agents", status: "fail", detail: "no coding agent found on PATH", fix: "npm install -g @anthropic-ai/claude-code" })

  // Accounts with their own profile folders.
  for (const a of opts.accounts.filter((x) => x.profileDir)) {
    const ok = existsSync(a.profileDir!)
    add({
      id: `account:${a.id}`,
      label: `account ${a.id}`,
      status: ok ? "ok" : "fail",
      detail: ok ? a.profileDir! : `profile folder ${a.profileDir} is missing`,
      fix: ok ? null : `arco account login ${a.id}`,
    })
  }

  // Where outside agents' records are read from.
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

  // Global hooks for Claude Code sessions started elsewhere.
  for (const a of opts.accounts.filter((x) => x.provider === "claude" && agents.claude.installed)) {
    const h = hookStatus(a, selfCommand())
    add({
      id: `hooks:${a.id}`,
      label: `hooks ${a.id}`,
      status: h.error ? "warn" : h.installed.length && !h.stale.length ? "ok" : "info",
      detail: h.error ?? (h.installed.length ? (h.stale.length ? "installed, but they run a different arco" : "installed") : "not installed: outside sessions' status comes from their records only"),
      fix: h.error ? null : !h.installed.length || h.stale.length ? "arco hooks install" : null,
    })
  }

  // This repository.
  const repo = await G.mainRepoRoot(opts.cwd)
  if (!repo) add({ id: "repo", label: "repository", status: "info", detail: `${opts.cwd} is not in a git repository; agents run in place there`, fix: null })
  else {
    let cfgOk = true
    try {
      const cfg = loadRepoConfig(repo)
      for (const name of Object.keys(cfg.pipelines ?? {})) {
        try {
          resolvePipeline(name, cfg.pipelines)
        } catch (e) {
          cfgOk = false
          add({ id: `pipeline:${name}`, label: `pipeline ${name}`, status: "fail", detail: (e as Error).message, fix: null })
        }
      }
      const location = cfg.worktree.location ?? loadUserConfig().worktree.location
      const base = G.worktreeBase(repo, location)
      let writable = true
      try {
        // Check the nearest folder that exists; the doctor itself creates nothing.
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

  // Opening sessions in their own terminal window.
  try {
    const t = terminalCommand("doctor", "arco", opts.cwd)
    add({ id: "terminal", label: "arco open", status: "ok", detail: `opens sessions with ${t.terminal}`, fix: null })
  } catch (e) {
    add({ id: "terminal", label: "arco open", status: "warn", detail: (e as Error).message, fix: null })
  }
  return checks
}
