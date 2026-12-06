/**
 * arco: run Claude Code, Codex, OpenCode and other coding agents in parallel, each in its own
 * git worktree, from one dashboard.
 *
 * Output contract: stdout holds only the result, everything else goes to stderr;
 * --json prints exactly one JSON document; exit 0 done, 1 failed, 2 usage error. Errors say what
 * failed and give one exact next command when there is one.
 */
import path from "node:path"
import {
  ArcoClient,
  ArcoError,
  isDaemonRunning,
  isInside,
  openInTerminal,
  paths,
  sessionHome,
  stopDaemon,
  VERSION,
  type AccountInfo,
  type AccountStatus,
  type ProjectInfo,
  type ProjectView,
  type SessionInfo,
  AGENT_KINDS,
  type AgentKind,
  type AccountProvider,
  type Gateway,
  type TaskType,
} from "@arco/core"
import { formatCost, formatLimits, formatTokens, type UsageRow, type UsageSummary } from "@arco/core"
import {
  isProfileId,
  isTaskType,
  listModels,
  loadSettings,
  PROFILE_IDS,
  PROFILE_LABELS,
  setDefaultType,
  TASK_TYPES,
  updateProfile,
  type Settings,
} from "@arco/core"
import {
  formatPull,
  formatReport,
  formatStarted,
  formatWait,
  serveMcp,
  type Requester,
  type ChildReport,
  type PullResult,
  type WaitResult,
} from "@arco/core"
import {
  agentVersions,
  atWork,
  CHANNELS,
  checkUpdate,
  loadUserConfig,
  saveNaming,
  resolveArgv,
  updateCommand,
  AGENT_PACKAGES,
  refreshModelManifest,
  resetFromText,
  restartDaemon,
  saveNotify,
  savePower,
  saveSessionDefaults,
  sessionPref,
  SESSION_PREFS,
  updateArco,
  type DaemonRestart,
  type SessionPref,
  type UserConfig,
} from "@arco/core"
import { parseArgs } from "./args.ts"
import { attach } from "./attach.ts"
import { acpBridge } from "./acp-bridge.ts"
import { runHook } from "./hook.ts"

const VALUE_FLAGS = [
  "auto",
  "session",
  "agents",
  "rm",
  "for",
  "until",
  "continue-after-restart",
  "resume-at-reset",
  "notify",
  "watch-pr",
  "desktop",
  "bell",
  "finished",
  "ntfy",
  "webhook",
  "keep-awake",
  "agent",
  "account",
  "gateway",
  "skill",
  "ref",
  "plugin",
  "base",
  "title",
  "summary",
  "file",
  "model",
  "repo",
  "into",
  "message",
  "from",
  "approve",
  "name",
  "type",
  "effort",
  "parent",
  "timeout",
  "a",
  "t",
  "m",
]

const HELP = `arco - parallel coding agents, one dashboard

Usage
  arco                          open arco: choose a project, then its dashboard
  arco new [prompt] [options]   start an agent in a new worktree
      --type general|ui|backend|fullstack|tough|bugfix|research
                      the kind of work; its profile picks agent, model and effort (arco settings)
      --agent claude|codex|opencode|shell   (default: the type's profile, else claude)
      --agents claude,codex[:model]…        the same task for each, each in its own worktree
      --account <id|label|auto>             which login to use (default: the type's profile)
      --model <m>     model for this session (e.g. haiku, gpt-6-luna)
      --effort <e>    effort for this session (e.g. high; Claude and Codex)
      --title <text>  --base <ref>  --no-worktree  --open  --review
      --acp [--approve auto]   drive the agent over the Agent Client Protocol
                               (exact status; permission prompts answered in arco)
  arco ls [--no-external]       list sessions, including agents arco didn't start
  arco adopt <id> [--force]     continue an outside agent's conversation inside arco
  arco attach <id> [--view]     attach this terminal (Ctrl+] detaches; the agent keeps running)
  arco open <id>                open the session in a new terminal tab/window
  arco send <id> <text>         type a message into a session and press Enter
  arco queue <id> [text] [--rm n] [--clear]
                                a message for its next turn: typed in when the turn ends (at once
                                if it's waiting); kept while it's stopped. No text: the queue
      --keys       send exact keystrokes instead ("1\\r", "\\e")
  arco stop <id> [--force]      stop the agent process
  arco resume <id> [--at-reset | --cancel]
                                restart a stopped/detached agent with its conversation; one held by its
                                usage limit goes on now, or (--at-reset) once the limit resets
  arco rm <id> [--keep-worktree] [--delete-branch]
  arco done [id] [--summary s]  mark a task finished (agents can call this themselves)
  arco snooze <id> [--for 2h | --until 5pm | --off]
                                out of sight and quiet until then (default an hour); it wakes early
                                when it needs your approval or input, or fails
  arco clean [--dry-run] [--here]
                                remove the worktrees of finished work (done, merged, or a review
                                that's over); any with uncommitted changes stay, and are listed
  arco diff <id> [--stat] [--file f]
  arco turns <id> [n] [--stat]  each turn's checkpoint and what it changed; with n, that turn's diff
  arco rewind <id> <n> [--quiet]
                                the files back as they were after turn n (0: before the first); what
                                was there becomes a checkpoint, so it can be undone. The agent is told
                                unless --quiet
  arco conflicts                files touched by several sessions, predicted merge conflicts
  arco usage [--here|--repo p] [--sessions]   tokens, cost and plan limits, with where each number came from
  arco merge <id...> [--into <branch>] [--squash|--ff] [--message m]
                                land the work (pending changes are committed first); stops at a conflict
  arco stack <id...> --into <branch> [--base <ref>] [--dry-run]
                                merge several sessions onto an integration branch (created if new), in an
                                order that merges cleanly; the ones that conflict are listed
  arco sync <id> [--from <ref>] [--no-send]
                                merge the base into the agent's branch; conflicts go back to the agent
  arco pr <id> [--base b] [--draft] [--dry-run]   push the branch and open a pull request; arco then
                                watches it: a failed check, a conflict or a reviewer's comment wakes
                                the agent, and a merge marks it done
  arco pr <id> --watch | --unwatch   watch the pull request of its branch (made elsewhere), or stop
  arco review <id> [--agent a] [--account x] [--auto-apply]
  arco review apply <review-id> send a finished review back to the author
  arco handoff <id> [--agent a|auto] [--account x] [--model m] [--acp] [--message note]
                                stop the agent and continue its task with another one in the same worktree
  arco switch <id> [--account x] [--model m|default] [--effort e|default] [--force]
                                go on with the same conversation on another account of the same provider
                                (Claude Code, Codex), or with another model or effort; between turns
  arco spawn "<task>" [--build] [--type t] [--agent a] [--model m] [--effort e] [--title t] [--parent id]
                                start a sub-agent under this session (from inside an arco session, or --parent):
                                research (default) reads your checkout and reports; --build works in its own worktree
  arco wait [id...] [--any] [--timeout s]   wait for sub-agents to finish; prints what they found and changed
  arco result <id>              a sub-agent's full final message and changed files
  arco pull <id>                merge a build sub-agent's changes into the parent's checkout (uncommitted)
  arco mcp                      the arco tools over MCP on stdio (every agent arco starts gets them)
  arco pipelines                pipelines from arco.toml plus the built-in ones (review, compare)
  arco schedules [run <name>]   prompts and pipelines on a schedule ([[schedules]] in arco.toml), in
                                saved projects: when each runs next; run starts one now
  arco scripts                  this project's scripts ([scripts] in arco.toml: dev = "bun run dev")
  arco script <name> [--session id]
                                run one in a new shell session: in that session's worktree, else here
  arco run <pipeline> "<task>"  run a pipeline: build, review, apply findings, merge
  arco runs [id] | runs stop <id>   pipeline runs and their steps
  arco project ls | add [folder] [--name n] | rename <project> <name> | rm <project> | show <project>
                                saved project folders: one repo, or a parent of several
  arco account ls [--refresh] | add <provider> <label> [--no-inherit] | login <id> [--force] | logout <id>
              | default <id> | rm <id>
                                your logins per provider, and who each is signed in as; login on a
                                signed-in account needs --force (Codex signs it out when it starts)
  arco account add <claude|codex|opencode> [label] --gateway <vercel|openrouter>
              | key <id> [--clear]
                                an account whose agent runs its models through Vercel AI Gateway or
                                OpenRouter; key reads its API key (piped, or typed unseen)
  arco settings                 task types and review: which agent, model and effort each gets
  arco settings set <profile> [--agent a|default] [--account x|auto|default] [--model m|default] [--effort e|default]
  arco settings default <type>  the task type new agents start as
  arco settings models <agent> [--refresh]
                                models and effort levels arco found for an agent; --refresh fetches
                                arco's newest model list (for agents that don't list their own)
  arco settings sessions [--continue-after-restart on|off] [--resume-at-reset on|off] [--notify on|off]
                                what every session does by default after a restart, at a usage limit,
                                and whether it tells you when it needs you
  arco settings session <id> [--continue-after-restart …] [--resume-at-reset …] [--notify on|off|default]
                                one session's own choices (the dashboard: e)
  arco settings notify [--desktop on|off] [--bell on|off] [--finished on|off] [--ntfy <url>|off]
              [--webhook <url>|off] [--test]
                                how arco tells you an agent needs you; --test sends one now
  arco settings power [--keep-awake on|off]   keep the computer awake while agents work
  arco settings naming [--auto on|off] [--model m]
                                a new task's title and branch name from a cheap model (claude -p,
                                haiku): a few tokens each, so off unless turned on
  arco hooks status|install|uninstall [--account a | --agent antigravity|grok]
                                Claude Code hooks for agents started outside arco (exact status);
                                with --agent, arco's entries in agy's or grok's own config files
  arco hooks status|install --agent codex [--account a]
                                Codex's own hooks in arco's Codex sessions (exact status), once the
                                account trusts them: install opens Codex's review of them
  arco init [--write [--agent a] [--model m]]
                                lay this repository out for coding agents: AGENTS.md (CLAUDE.md points
                                to it), .agents/skills, arco.toml; --write: an agent fills in AGENTS.md
  arco skills [ls] [-g | --project]
                                skills (SKILL.md folders) of this project (.agents/skills, shared
                                through git) and of this machine (-g: ~/.agents/skills), for every agent
  arco skills add <source> [--skill a,b | --all | --list] [-g] [--ref r] [--force]
                                from owner/repo, a github.com or skills.sh URL, a git URL or a folder;
                                checked against skills.sh's security audits first
  arco skills rm <name...> [-g] | check [name...] | update [name...] [--force] | restore [--force]
                                restore installs a project's skills as its skills-lock.json pins them
                                and puts their links for Claude Code right
  arco skills links [--enable]  what a project's skill links can be here, put right; on Windows, links
                                git can share need Developer Mode: --enable opens that setting
  arco skills search <words> | suggest | news | refresh [--force]
                                find skills in the catalogs (official collections, your own) and on
                                skills.sh; suggest: what fits this project's stack; news: what's new
  arco skills catalogs [add|rm <owner/repo>]
  arco skills scout [--agent a] [--model m]
                                a read-only research agent looks for skills and plugins for this project
  arco plugins [ls] | add <source> [--plugin p] [--agent a,b] [--project] | rm <plugin> [--agent a] [--project] | sync
                                agent plugins through each agent's own plugin command (Claude Code, Codex,
                                Antigravity, Grok), for every account; --project records it in arco.toml
                                for the team, and sync installs a project's plugins here
  arco daemon run|start|stop|restart|status
                                restart: a fresh daemon (after an update); its agents continue where they were
  arco doctor                   check agents, git, terminal, and daemon
  arco agents [update [agent]]  the coding agents installed here, their versions and the latest;
                                update one (or every outdated one) through the package manager that
                                installed it (npm, bun, pnpm); others say how to update them
  arco triage ["what went wrong"] [--agent a] [--model m]
                                your own agent reads arco's logs and state, finds the likely cause and
                                drafts an issue in ~/.arco; it changes and posts nothing without asking
  arco update [latest|next|<version>] [--check]
                                install another arco release with whatever installed this one (npm,
                                bun, pnpm, yarn, or the install scripts); --check only looks

Global options: --json  --help`

/** 1234567 → 1.2M, as install counts are usually read. */
/**
 * A value flag's text: undefined when it isn't given (or is negated), a usage error when it's given
 * without a value (`arco new --model` at the end of the line).
 */
function flagText(flags: Record<string, string | boolean>, ...names: string[]): string | undefined {
  for (const name of names) {
    const v = flags[name]
    if (v === undefined || v === false) continue
    if (v === true) throw new ArcoError("missing_argument", `--${name} needs a value.`)
    return v
  }
  return undefined
}

/** An agent flag's value, checked against the agents arco runs. */
function flagAgent(flags: Record<string, string | boolean>, ...names: string[]): AgentKind | undefined {
  const v = flagText(flags, ...names)
  if (v !== undefined && !AGENT_KINDS.includes(v as AgentKind))
    throw new ArcoError("invalid_arguments", `Unknown agent ${v}. Use one of: ${AGENT_KINDS.join(", ")}.`)
  return v as AgentKind | undefined
}

/** A task type flag's value, checked against the task types. */
function flagTaskType(flags: Record<string, string | boolean>): TaskType | undefined {
  const v = flagText(flags, "type")
  if (v !== undefined && !isTaskType(v))
    throw new ArcoError(
      "invalid_arguments",
      `Unknown task type ${v}. Use one of: ${TASK_TYPES.map((t) => t.id).join(", ")}.`,
    )
  return v
}

/** An agent flag where "auto" (arco picks) is allowed, and is what nothing given means. */
function flagAgentOrAuto(flags: Record<string, string | boolean>, ...names: string[]): AgentKind | "auto" {
  return flagText(flags, ...names) === "auto" ? "auto" : (flagAgent(flags, ...names) ?? "auto")
}

function formatCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}k`
  return String(n)
}

function out(json: boolean, value: unknown, human: () => string) {
  process.stdout.write(
    json
      ? JSON.stringify(value, null, process.stdout.isTTY ? 2 : 0) + "\n"
      : human() + (human().endsWith("\n") ? "" : "\n"),
  )
}

const STATUS_GLYPH: Record<string, string> = {
  starting: "…",
  working: "●",
  waiting: "◐",
  exited: "✓",
  failed: "✗",
  stopped: "■",
  detached: "○",
  queued: "…",
  idle: "◌",
}

/** The flag and the words for each session setting. */
const PREF_FLAGS: Record<SessionPref, string> = {
  continueAfterRestart: "continue-after-restart",
  resumeAtLimitReset: "resume-at-reset",
  notify: "notify",
  watchPr: "watch-pr",
}
const PREF_LABELS: Record<SessionPref, string> = {
  continueAfterRestart: "continue after arco restarts",
  resumeAtLimitReset: "resume when its usage limit resets",
  notify: "tell you when it needs you",
  watchPr: "watch its pull request",
}

/** A pull request in a few words: "2 checks failed", "checks passed", "merged". */
function prState(p: { state: string; checks: Record<string, string>; mergeable?: string }) {
  if (p.state !== "OPEN") return p.state.toLowerCase()
  const c = Object.values(p.checks)
  const failed = c.filter((x) => x === "failed").length
  const state = failed
    ? `${failed} ${failed === 1 ? "check" : "checks"} failed`
    : !c.length
      ? "no checks"
      : c.every((x) => x === "passed")
        ? "checks passed"
        : "checks running"
  return p.mergeable === "CONFLICTING" ? `${state}, conflicts with its base` : state
}

/**
 * What arco triage asks the user's own agent: read arco's state and logs, find the likely cause,
 * draft an issue without anything private, and change or post nothing without asking.
 */
function triagePrompt(what: string) {
  const date = new Date().toISOString().slice(0, 10)
  return [
    `You're helping the user find out why arco (a tool that runs coding agents side by side) misbehaved${what ? `: ${what}` : ""}.`,
    `arco ${VERSION} on ${process.platform} ${process.arch}. Its state is in this folder, ${paths.home}:`,
    "- logs/daemon.log: the daemon's log, newest lines last",
    "- arco.db: SQLite, with sessions and events tables (read it with sqlite3 if you have it)",
    "- sessions/<id>/output.log: each session's terminal output",
    "- config.toml: the user's settings",
    "Run these too, and read what they say: arco doctor --json, arco ls --json, arco daemon status --json.",
    `Work out what happened and its likely cause. Then write a draft issue for arco's maintainers into triage-${date}.md in this folder: what happened, the steps that lead to it, what was expected, the arco version and platform, and the log lines that show it. Leave out anything private: email addresses, keys and tokens, file contents, and names in paths.`,
    "Change no file other than that draft, don't stop or restart anything, and don't post the issue anywhere: show the user the draft and ask before you do anything else with it.",
  ].join("\n")
}

/** A time to come as a clock reading: 5:40 AM, or Tue 5:40 AM when it isn't today. */
function clockAt(at: number) {
  const d = new Date(at)
  const time = d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
  return d.toDateString() === new Date().toDateString()
    ? time
    : `${d.toLocaleDateString(undefined, { weekday: "short" })} ${time}`
}

/** How long until a time to come: 2h 13m, 45m, 3d 4h. */
function untilAt(at: number) {
  const m = Math.max(1, Math.round((at - Date.now()) / 60000))
  if (m < 60) return `${m}m`
  if (m < 1440) return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`
  return `${Math.floor(m / 1440)}d ${Math.floor((m % 1440) / 60)}h`
}

/** A session held by its usage limit: limited, and when it resets or goes on, where that's known. */
function limitLabel(s: SessionInfo) {
  const r = s.meta.limitReset as { at: number } | null | undefined
  if (!r) return "limited"
  return `limited, ${s.meta.resumeAtReset ? "resumes" : "resets"} ${clockAt(r.at)}`
}

function ago(ts: number | null) {
  if (!ts) return "-"
  const s = Math.round((Date.now() - ts) / 1000)
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.round(s / 60)}m`
  if (s < 86400) return `${Math.round(s / 3600)}h`
  return `${Math.round(s / 86400)}d`
}

/** `arco send <id> --keys "1\r"`: \r Enter, \e Escape, \t Tab, \xNN any byte. */
function decodeKeys(s: string) {
  return s
    .replace(/\\x([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\r/g, "\r")
    .replace(/\\e/g, "\x1b")
    .replace(/\\t/g, "\t")
}

function repoName(p: string | null) {
  return p ? p.split(/[\\/]/).filter(Boolean).pop()! : "-"
}

/** "you@x.com · team" / "not signed in" / "unknown": who an account is signed in as. */
/** A secret: piped in, or typed at a prompt (on stderr) that doesn't show it. */
async function readSecret(prompt: string): Promise<string> {
  if (!process.stdin.isTTY) return (await new Response(Bun.stdin.stream()).text()).trim()
  process.stderr.write(prompt)
  const stdin = process.stdin
  return new Promise((resolve, reject) => {
    let v = ""
    const done = (err?: Error) => {
      stdin.off("data", on)
      stdin.setRawMode(false)
      stdin.pause()
      process.stderr.write("\n")
      if (err) reject(err)
      else resolve(v.replace(/\x1b\[20[01]~/g, "").trim())
    }
    const on = (d: Buffer | string) => {
      for (const ch of String(d)) {
        if (ch === "\r" || ch === "\n") return done()
        if (ch === "\x03") return done(new ArcoError("cancelled", "Cancelled; no key was saved."))
        if (ch === "\x7f" || ch === "\b") v = v.slice(0, -1)
        else if (ch >= " ") v += ch
      }
    }
    stdin.setRawMode(true)
    stdin.setEncoding("utf8")
    stdin.on("data", on)
    stdin.resume()
  })
}

function signedInAs(st: AccountStatus | undefined): string {
  if (!st || st.signedIn === null) return "unknown"
  if (!st.signedIn) return "not signed in"
  return [st.email ?? st.method ?? "signed in", st.plan].filter(Boolean).join(" · ")
}

/** The agent, with its account when it isn't the default one: claude@work. */
function agentLabel(s: SessionInfo) {
  return `${s.agent}${s.accountId && !s.accountId.endsWith(":default") ? `@${s.accountId.split(":")[1]}` : ""}`
}

function sessionRow(s: SessionInfo) {
  const snoozed =
    typeof s.meta.snoozedUntil === "number" && s.meta.snoozedUntil > Date.now()
      ? `, snoozed until ${clockAt(s.meta.snoozedUntil)}`
      : ""
  const status =
    (s.done
      ? "done"
      : s.meta.blocker === "usage limit"
        ? limitLabel(s)
        : s.attention
          ? `${s.status}:${s.attention}`
          : s.status) + snoozed
  const changed = s.meta.changed as { files: number; plus: number; minus: number } | undefined
  return [
    s.id,
    `${STATUS_GLYPH[s.status] ?? "?"} ${status}`,
    agentLabel(s),
    s.kind === "external" ? String(s.meta.where ?? "outside arco") : "arco",
    repoName(s.repoPath),
    s.branch ?? (s.kind === "review" ? "(review)" : "-"),
    changed ? `+${changed.plus} -${changed.minus}` : "",
    s.attached ? `${s.attached}⧉` : "",
    ago(s.lastActivityAt ?? s.updatedAt),
    s.title,
  ]
}

function table(rows: string[][], header: string[]) {
  if (!process.stdout.isTTY) return [header, ...rows].map((r) => r.join("\t")).join("\n")
  const all = [header, ...rows]
  const widths = header.map((_, i) => Math.max(...all.map((r) => (r[i] ?? "").length)))
  return all.map((r) => r.map((c, i) => (i === r.length - 1 ? c : c.padEnd(widths[i]!))).join("  ")).join("\n")
}

/**
 * A bordered table for a terminal, tab-separated when stdout isn't one. The last column is cut
 * to the terminal's width, so a long one never wraps the borders.
 */
function boxTable(rows: string[][], header: string[]) {
  if (!process.stdout.isTTY) return [header, ...rows].map((r) => r.join("\t")).join("\n")
  const all = [header, ...rows]
  const widths = header.map((_, i) => Math.max(...all.map((r) => (r[i] ?? "").length)))
  // Every column takes its width plus a space either side and a border; one more border closes it.
  // One column is left spare: a line that fills the terminal exactly wraps early in some consoles.
  const last = widths.length - 1
  const room = (process.stdout.columns || 80) - widths.slice(0, last).reduce((n, w) => n + w + 3, 0) - 5
  widths[last] = Math.max(Math.min(widths[last]!, room), header[last]!.length)
  const cell = (s: string, w: number) => (s.length > w ? s.slice(0, w - 1) + "…" : s.padEnd(w))
  const rule = (l: string, m: string, r: string) => l + widths.map((w) => "─".repeat(w + 2)).join(m) + r
  const row = (r: string[]) => "│" + widths.map((w, i) => ` ${cell(r[i] ?? "", w)} `).join("│") + "│"
  return [rule("╭", "┬", "╮"), row(header), rule("├", "┼", "┤"), ...rows.map(row), rule("╰", "┴", "╯")].join("\n")
}

/** Agents a daemon ran, by id, agent, project and task. */
function agentTable(sessions: SessionInfo[]) {
  return boxTable(
    sessions.map((s) => [s.id, agentLabel(s), repoName(s.repoPath ?? s.worktreePath), s.title]),
    ["ID", "AGENT", "PROJECT", "TASK"],
  )
}

/** What a restart did: the version that runs now, and which of the old daemon's agents continue. */
function restartText(r: DaemonRestart) {
  const lines = [`arco daemon ${r.before ? "restarted" : "started"} (arco ${r.version}, pid ${r.pid}).`]
  const c = r.continued.length
  const d = r.detached.length
  if (c)
    lines.push(
      `${c === 1 ? "This agent continues where it was" : `These ${c} agents continue where they were`}:`,
      agentTable(r.continued),
    )
  if (d) {
    lines.push(
      `${d === 1 ? "This agent stays" : `These ${d} agents stay`} detached:`,
      boxTable(
        r.detached.map((s) => [
          s.id,
          agentLabel(s),
          repoName(s.repoPath ?? s.worktreePath),
          String(s.meta.notContinued ?? "nothing was saved to continue it"),
        ]),
        ["ID", "AGENT", "PROJECT", "WHY"],
      ),
      `Resume ${d === 1 ? "it" : "one"}: arco resume ${d === 1 ? r.detached[0]!.id : "<id>"}`,
    )
  }
  return lines.join("\n")
}

async function main(argv: string[]): Promise<number> {
  // Runs inside an ACP session's terminal; its arguments belong to the agent command, unparsed.
  if (argv[0] === "acp-bridge") return acpBridge(argv.slice(1))
  const { positionals, flags } = parseArgs(argv, VALUE_FLAGS)
  const json = Boolean(flags.json)
  const [cmd, ...rest] = positionals

  if (flags.help || flags.h || cmd === "help") {
    process.stdout.write(HELP + "\n")
    return 0
  }
  if (flags.version || flags.v) {
    out(json, { version: VERSION }, () => VERSION)
    return 0
  }

  // Agents run this on every prompt and turn; main.ts sends it straight to hook.ts, this is for
  // the same command with its flags first.
  if (cmd === "hook") return runHook(argv)

  if (cmd === "daemon") {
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

  if (!cmd) {
    const { runTui } = await import("@arco/tui")
    await runTui({ cwd: process.cwd() })
    return 0
  }

  // The arco tools for agents (MCP on stdio): stdout carries protocol messages only, and the daemon
  // is never started from here (the agent that runs this was started by it).
  if (cmd === "mcp") {
    let client: ArcoClient | null = null
    const request: Requester = async (method, ...params) => {
      if (!client) {
        client = await ArcoClient.connect({ autostart: false, client: "mcp" })
        client.onClose = () => (client = null)
      }
      return client.request(method, ...params)
    }
    // ARCO_TOOLS=0: an agent whose MCP servers are global (agy, grok) runs this in sessions without the tools.
    const parentId = process.env.ARCO_TOOLS === "0" ? null : process.env.ARCO_SESSION_ID || null
    await serveMcp({ parentId, request, input: Bun.stdin.stream(), write: (line) => void process.stdout.write(line) })
    ;(client as ArcoClient | null)?.close()
    return 0
  }

  if (cmd === "attach") {
    if (!rest[0]) throw new ArcoError("missing_argument", "Which session? Pass its id.", "arco ls")
    return attach(rest[0], { view: Boolean(flags.view) })
  }

  // Releases come from the npm registry: no daemon needed, except to say which version it still runs.
  if (cmd === "update") {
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
    const r = await updateArco(spec, (line) => process.stderr.write(line + "\n"))
    // The daemon keeps running the version it started with. With no agent mid-turn it restarts on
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

  // The agents installed here: from their own --version and the npm registry, no daemon needed.
  if (cmd === "agents") {
    const all = await agentVersions()
    if (rest[0] !== "update") {
      out(json, { agents: all }, () =>
        all.length
          ? `${boxTable(
              all.map((v) => [
                v.agent,
                v.installed ?? "?",
                v.latest ?? "unknown",
                v.outdated ? "update" : v.latest ? "up to date" : "",
                v.owner === "manual" ? (v.update ?? "manual") : v.owner,
              ]),
              ["AGENT", "INSTALLED", "LATEST", "", "UPDATES WITH"],
            )}${all.some((v) => v.outdated) ? "\nUpdate: arco agents update [agent]" : ""}`
          : "None of the agents arco tracks releases for (Claude Code, Codex, OpenCode) is installed.",
      )
      return 0
    }
    const named = rest[1] as AgentKind | undefined
    if (named && !AGENT_PACKAGES[named])
      throw new ArcoError("invalid_arguments", `arco tracks releases for ${Object.keys(AGENT_PACKAGES).join(", ")}.`)
    const targets = all.filter((v) => (named ? v.agent === named : v.outdated))
    if (named && !targets.length) throw new ArcoError("not_found", `${named} isn't installed here.`)
    const done: { agent: string; from: string | null; to: string | null; how: string }[] = []
    for (const v of targets) {
      if (!v.outdated && named) {
        done.push({
          agent: v.agent,
          from: v.installed,
          to: v.installed,
          how: v.latest ? "up to date" : "latest unknown",
        })
        continue
      }
      const cmd = updateCommand(v.owner, AGENT_PACKAGES[v.agent]!)
      if (!cmd) {
        if (named)
          throw new ArcoError(
            "not_owned",
            `${v.agent} wasn't installed with npm, bun or pnpm, so arco leaves updating it to you.`,
            v.update ?? undefined,
          )
        done.push({
          agent: v.agent,
          from: v.installed,
          to: null,
          how: `yourself: ${v.update ?? "the way you installed it"}`,
        })
        continue
      }
      process.stderr.write(`${cmd.join(" ")}\n`)
      const p = Bun.spawn(resolveArgv(cmd), { stdin: "ignore", stdout: 2, stderr: 2, windowsHide: true })
      const code = await p.exited
      if (code !== 0) throw new ArcoError("update_failed", `${cmd.join(" ")} exited ${code}.`)
      done.push({ agent: v.agent, from: v.installed, to: v.latest, how: v.owner })
    }
    out(json, { updated: done }, () =>
      done.length
        ? done
            .map((d) => `${d.agent}: ${d.to && d.to !== d.from ? `${d.from} → ${d.to} (${d.how})` : d.how}`)
            .join("\n")
        : "Every agent is up to date.",
    )
    return 0
  }

  // Settings live in config.toml: no daemon needed.
  if (cmd === "settings") {
    const sub = rest[0] ?? "show"
    const showSettings = (st: Settings) =>
      out(json, { settings: st }, () => {
        const rows = PROFILE_IDS.map((id) => {
          const p = st.profiles[id]
          const agent = p.agent ?? (id === "review" ? "auto" : "default")
          return [
            `${PROFILE_LABELS[id]}${id === st.defaultType ? " (default)" : ""}`,
            id,
            agent,
            p.account ?? "default",
            p.model ?? "default",
            p.effort ?? "default",
          ]
        })
        return `${boxTable(rows, ["TYPE", "ID", "AGENT", "ACCOUNT", "MODEL", "EFFORT"])}\n"default" is the agent's own (the account: the provider's default one); review "auto" picks a different provider than the author. Saved in ${paths.config}`
      })
    if (sub === "show") {
      showSettings(loadSettings())
      return 0
    }
    if (sub === "set") {
      const id = rest[1]
      if (!id || !isProfileId(id))
        throw new ArcoError("invalid_arguments", `Which profile? One of: ${PROFILE_IDS.join(", ")}.`, "arco settings")
      if (
        flags.agent === undefined &&
        flags.account === undefined &&
        flags.model === undefined &&
        flags.effort === undefined
      ) {
        throw new ArcoError(
          "missing_argument",
          "Nothing to set: pass --agent, --account, --model and/or --effort.",
          `arco settings set ${id} --agent codex --effort high`,
        )
      }
      const str = (v: unknown) => (v === undefined ? undefined : String(v))
      showSettings(
        await updateProfile(id, {
          agent: str(flags.agent),
          account: str(flags.account),
          model: str(flags.model),
          effort: str(flags.effort),
        }),
      )
      return 0
    }
    if (sub === "default") {
      const type = rest[1]
      if (!type || !isTaskType(type))
        throw new ArcoError("invalid_arguments", `Which task type? One of: ${TASK_TYPES.map((t) => t.id).join(", ")}.`)
      showSettings(setDefaultType(type))
      return 0
    }
    if (sub === "models" && flags.refresh) {
      const r = await refreshModelManifest()
      out(json, r, () =>
        r.changed
          ? `arco's model list is now from ${r.updatedAt} (${r.from}).`
          : `arco's model list from ${r.updatedAt} is the newest.`,
      )
      if (!rest[1]) return 0
    }
    if (sub === "models") {
      const agent = rest[1] as AgentKind
      if (!agent || !AGENT_KINDS.includes(agent))
        throw new ArcoError("invalid_arguments", `Which agent? One of: ${AGENT_KINDS.join(", ")}.`)
      const m = await listModels(agent)
      out(json, { models: m }, () =>
        m.models.length
          ? `${table(
              m.models.map((x) => [x.id, x.label === x.id ? "" : x.label, (x.efforts ?? m.efforts).join(" ")]),
              ["MODEL", "NAME", "EFFORT"],
            )}\nfrom ${m.source}`
          : `No models listed (${m.source}).`,
      )
      return 0
    }
    // The defaults in [sessions]: no daemon needed.
    if (sub === "sessions") {
      const patch: Partial<Record<SessionPref, boolean>> = {}
      for (const k of SESSION_PREFS) {
        const v = flags[PREF_FLAGS[k]]
        if (v === undefined) continue
        if (v !== "on" && v !== "off") throw new ArcoError("invalid_arguments", `--${PREF_FLAGS[k]} is on or off.`)
        patch[k] = v === "on"
      }
      const now = Object.keys(patch).length ? saveSessionDefaults(patch) : loadUserConfig().sessions
      out(
        json,
        { sessions: now },
        () => `${boxTable(
          SESSION_PREFS.map((k) => [PREF_LABELS[k], now[k] ? "on" : "off"]),
          ["EVERY SESSION", "DEFAULT"],
        )}
One session's own: arco settings session <id>. Saved in ${paths.config}`,
      )
      return 0
    }
    // How arco tells you: config.toml's [notify]; --test asks the daemon to send one.
    if (sub === "notify") {
      const patch: Partial<UserConfig["notify"]> = {}
      for (const k of ["desktop", "bell", "finished"] as const) {
        const v = flags[k]
        if (v === undefined) continue
        if (v !== "on" && v !== "off") throw new ArcoError("invalid_arguments", `--${k} is on or off.`)
        patch[k] = v === "on"
      }
      for (const k of ["ntfy", "webhook"] as const) {
        const v = flags[k]
        if (v === undefined) continue
        if (v === "off") patch[k] = ""
        else if (typeof v === "string" && /^https?:\/\/\S+$/.test(v)) patch[k] = v
        else throw new ArcoError("invalid_arguments", `--${k} is a URL (https://…) or off.`)
      }
      const now = Object.keys(patch).length ? saveNotify(patch) : loadUserConfig().notify
      let test: { desktop: boolean; ntfy: string | null; webhook: string | null } | null = null
      if (flags.test) {
        const d = await ArcoClient.connect({ client: "cli" })
        try {
          test = await d.request("notify.test")
        } finally {
          d.close()
        }
      }
      const onOff = (b: boolean) => (b ? "on" : "off")
      const rows = [
        ["desktop notification", onOff(now.desktop)],
        ["the dashboard's bell", onOff(now.bell)],
        ["when a turn finishes too", onOff(now.finished)],
        ["phone (ntfy topic)", now.ntfy || "not set"],
        ["webhook", now.webhook || "not set"],
      ]
      const testLine = test
        ? `\nTest sent: desktop ${test.desktop ? "shown" : "off or unavailable"}${now.ntfy ? `, ntfy ${test.ntfy}` : ""}${now.webhook ? `, webhook ${test.webhook}` : ""}.`
        : ""
      out(
        json,
        { notify: now, test },
        () =>
          `${boxTable(rows, ["TELLS YOU BY", "NOW"])}\nPer session: arco settings session <id> --notify on|off. Saved in ${paths.config}${testLine}`,
      )
      return 0
    }
    if (sub === "naming") {
      const v = flags.auto
      if (v !== undefined && v !== "on" && v !== "off") throw new ArcoError("invalid_arguments", "--auto is on or off.")
      const patch: Partial<UserConfig["naming"]> = {}
      if (v !== undefined) patch.auto = v === "on"
      if (typeof flags.model === "string") patch.model = flags.model
      const now = Object.keys(patch).length ? saveNaming(patch) : loadUserConfig().naming
      out(
        json,
        { naming: now },
        () =>
          `names new tasks with a model: ${now.auto ? `on (${now.agent} ${now.model})` : "off"}\nA repository's conventions: [naming] instructions = "…" in its arco.toml. Saved in ${paths.config}`,
      )
      return 0
    }
    if (sub === "power") {
      const v = flags["keep-awake"]
      if (v !== undefined && v !== "on" && v !== "off")
        throw new ArcoError("invalid_arguments", "--keep-awake is on or off.")
      const now = v === undefined ? loadUserConfig().power : savePower({ keepAwake: v === "on" })
      out(
        json,
        { power: now },
        () => `keep the computer awake while agents work: ${now.keepAwake ? "on" : "off"}\nSaved in ${paths.config}`,
      )
      return 0
    }
    if (sub !== "session") throw new ArcoError("invalid_arguments", `Unknown settings command ${sub}.`, "arco settings")
  }

  const c = await ArcoClient.connect({ client: "cli" })
  try {
    // One session's own choices, kept by the daemon.
    if (cmd === "settings") {
      const id = rest[1]
      if (!id) throw new ArcoError("missing_argument", "Which session? Pass its id.", "arco ls")
      const prefs: Partial<Record<SessionPref, boolean | null>> = {}
      for (const k of SESSION_PREFS) {
        const v = flags[PREF_FLAGS[k]]
        if (v === undefined) continue
        if (v !== "on" && v !== "off" && v !== "default")
          throw new ArcoError("invalid_arguments", `--${PREF_FLAGS[k]} is on, off or default.`)
        prefs[k] = v === "default" ? null : v === "on"
      }
      const s: SessionInfo = Object.keys(prefs).length
        ? await c.request("session.prefs", { id, prefs })
        : await c.request("session.get", { id })
      const cfg = loadUserConfig()
      const own = (s.meta.prefs ?? {}) as Partial<Record<SessionPref, boolean>>
      const rows = SESSION_PREFS.map((k) => [
        PREF_LABELS[k],
        sessionPref(s.meta, k, cfg) ? "on" : "off",
        typeof own[k] === "boolean" ? "this session" : "default",
      ])
      out(
        json,
        {
          session: s.id,
          prefs: Object.fromEntries(
            SESSION_PREFS.map((k) => [k, { on: sessionPref(s.meta, k, cfg), own: typeof own[k] === "boolean" }]),
          ),
        },
        () => `${s.id}  ${s.title}
${boxTable(rows, ["SETTING", "NOW", "FROM"])}`,
      )
      return 0
    }
    switch (cmd) {
      case "ls":
      case "list": {
        const sessions: SessionInfo[] = await c.request("session.list", { external: flags.external !== false })
        out(json, { sessions }, () =>
          sessions.length
            ? table(sessions.map(sessionRow), [
                "ID",
                "STATUS",
                "AGENT",
                "WHERE",
                "REPO",
                "BRANCH",
                "CHANGES",
                "VIEWS",
                "ACTIVE",
                "TITLE",
              ])
            : 'No sessions yet. Start one: arco new "fix the flaky test"',
        )
        return 0
      }
      case "new": {
        const taskType = flags.type === undefined ? loadSettings().defaultType : String(flags.type)
        if (!isTaskType(taskType))
          throw new ArcoError(
            "invalid_arguments",
            `Unknown task type ${taskType}. Use one of: ${TASK_TYPES.map((t) => t.id).join(", ")}.`,
          )
        // --agents claude,codex:gpt-6-luna: the same task, each agent in its own worktree.
        if (typeof flags.agents === "string") {
          const picks = flags.agents
            .split(",")
            .map((x) => x.trim())
            .filter(Boolean)
            .map((x) => {
              const [a, ...m] = x.split(":")
              if (!AGENT_KINDS.includes(a as AgentKind) || a === "shell")
                throw new ArcoError(
                  "invalid_arguments",
                  `Unknown agent ${a}. Use agents from: ${AGENT_KINDS.filter((k) => k !== "shell").join(", ")}.`,
                )
              return { agent: a as AgentKind, model: m.join(":") || undefined }
            })
          if (picks.length < 2)
            throw new ArcoError(
              "invalid_arguments",
              "--agents takes two or more, comma-separated: claude,codex (or claude:opus,claude:haiku).",
            )
          const prompt = rest.join(" ").trim()
          if (!prompt)
            throw new ArcoError(
              "missing_argument",
              "What's the task? Give it after the options.",
              'arco new --agents claude,codex "fix the login test"',
            )
          const base = String(flags.title ?? flags.t ?? prompt.split("\n")[0]!.slice(0, 60))
          const sessions: SessionInfo[] = []
          for (const pk of picks) {
            sessions.push(
              await c.request("session.create", {
                agent: pk.agent,
                model: pk.model,
                taskType,
                prompt,
                title: `${base} (${pk.agent}${pk.model ? ` ${pk.model}` : ""})`,
                cwd: process.cwd(),
                worktree: true,
                baseRef: flagText(flags, "base"),
                cols: process.stdout.columns,
                rows: process.stdout.rows,
              }),
            )
          }
          out(
            json,
            { sessions },
            () =>
              `${boxTable(
                sessions.map((s) => [s.id, s.agent, String(s.meta.model ?? "default"), s.branch ?? s.worktreePath]),
                ["ID", "AGENT", "MODEL", "BRANCH"],
              )}\nCompare: arco diff <id>   review: arco review <id>   land one: arco merge <id>`,
          )
          return 0
        }
        const agentFlag = flags.agent ?? flags.a
        const agent = agentFlag === undefined ? undefined : (String(agentFlag) as AgentKind)
        if (agent !== undefined && !AGENT_KINDS.includes(agent))
          throw new ArcoError("invalid_arguments", `Unknown agent ${agent}. Use one of: ${AGENT_KINDS.join(", ")}.`)
        const prompt = rest.join(" ").trim() || undefined
        const s: SessionInfo = await c.request("session.create", {
          agent,
          taskType,
          effort: flagText(flags, "effort"),
          prompt,
          title: flagText(flags, "title", "t"),
          accountId: flagText(flags, "account"),
          cwd: process.cwd(),
          worktree: flags.worktree === undefined ? undefined : Boolean(flags.worktree),
          baseRef: flagText(flags, "base"),
          model: flagText(flags, "model", "m"),
          transport: flags.acp ? "acp" : undefined,
          approve: flags.approve === "auto" ? "auto" : undefined,
          cols: process.stdout.columns,
          rows: process.stdout.rows,
        })
        if (flags.review) await c.request("session.update", { id: s.id, meta: { autoReview: true, autoApply: true } })
        if (flags.open) openInTerminal(s.id, s.title, s.worktreePath)
        const how = [s.meta.model, s.meta.effort && `effort ${s.meta.effort}`].filter(Boolean).join(", ")
        out(
          json,
          { session: s },
          () =>
            `${s.id}  ${s.agent}${how ? ` (${how})` : ""} in ${s.worktreePath}${s.branch ? ` (${s.branch})` : ""}\n  attach: arco attach ${s.id}    new terminal: arco open ${s.id}`,
        )
        return 0
      }
      case "adopt": {
        if (!rest[0]) throw new ArcoError("missing_argument", "Which session? Pass its id.", "arco ls")
        const s: SessionInfo = await c.request("session.adopt", {
          id: rest[0],
          force: Boolean(flags.force),
          cols: process.stdout.columns,
          rows: process.stdout.rows,
        })
        if (process.stdout.isTTY && !json && !flags.detach) return attach(s.id)
        out(json, { session: s }, () => `Adopted as ${s.id}: arco attach ${s.id}`)
        return 0
      }
      case "open": {
        if (!rest[0]) throw new ArcoError("missing_argument", "Which session? Pass its id.", "arco ls")
        let s: SessionInfo = await c.request("session.get", { id: rest[0] })
        if (!["starting", "working", "waiting"].includes(s.status)) s = await c.request("session.resume", { id: s.id })
        const r = openInTerminal(s.id, s.title, s.worktreePath)
        out(
          json,
          { session: s, terminal: r.terminal },
          () =>
            `Opened ${s.id} in ${r.terminal}${s.attached ? ` (also attached in ${s.attached} other view${s.attached > 1 ? "s" : ""})` : ""}`,
        )
        return 0
      }
      case "send": {
        const [id, ...words] = rest
        if (!id || !words.length) throw new ArcoError("missing_argument", "Usage: arco send <id> <text>")
        await c.request(
          "session.send",
          flags.keys
            ? { id, raw: decodeKeys(words.join(" ")) }
            : { id, text: words.join(" "), submit: flags.submit !== false },
        )
        out(json, { ok: true }, () => `Sent to ${id}`)
        return 0
      }
      case "stop": {
        if (!rest[0]) throw new ArcoError("missing_argument", "Which session? Pass its id.", "arco ls")
        const r = await c.request("session.stop", { id: rest[0], force: Boolean(flags.force) })
        out(json, r, () => `Stopping ${rest[0]}`)
        return 0
      }
      case "resume": {
        const id = rest[0]
        if (!id) throw new ArcoError("missing_argument", "Which session? Pass its id.", "arco ls")
        if (flags["at-reset"] && flags.cancel)
          throw new ArcoError("invalid_arguments", "Pass --at-reset or --cancel, not both.")
        if (flags["at-reset"] || flags.cancel) {
          const s: SessionInfo = await c.request("session.resumeAtReset", { id, on: !flags.cancel })
          const r = s.meta.limitReset as { at: number; source: string } | null
          out(json, { session: s }, () =>
            flags.cancel || !r
              ? `${s.id} won't be asked to go on when its limit resets. Later: arco resume ${s.id}`
              : `${s.id} goes on at ${clockAt(r.at + 60_000)} (in ${untilAt(r.at + 60_000)}), a minute after its usage limit resets${r.source === "message" ? ", as its limit message said" : ""}.`,
          )
          return 0
        }
        const before = Date.now()
        const s: SessionInfo = await c.request("session.resume", { id })
        const asked = Number(s.meta.limitResumedAt ?? 0) >= before
        out(json, { session: s }, () =>
          asked
            ? `Asked ${s.id} to go on past its usage limit: arco attach ${s.id}`
            : `Resumed ${s.id}: arco attach ${s.id}`,
        )
        return 0
      }
      case "rm":
      case "remove": {
        if (!rest[0]) throw new ArcoError("missing_argument", "Which session? Pass its id.", "arco ls")
        await c.request("session.remove", {
          id: rest[0],
          worktree: !flags["keep-worktree"],
          deleteBranch: Boolean(flags["delete-branch"]),
        })
        out(json, { removed: rest[0] }, () => `Removed ${rest[0]}`)
        return 0
      }
      case "snooze": {
        const id = rest[0]
        if (!id) throw new ArcoError("missing_argument", "Which session? Pass its id.", "arco ls")
        let until: number | null = Date.now() + 3_600_000
        if (flags.off) until = null
        else if (typeof flags.for === "string") {
          const m = /^(\d+(?:\.\d+)?)\s*(m|min|mins|minutes?|h|hours?|d|days?)$/i.exec(flags.for.trim())
          if (!m) throw new ArcoError("invalid_arguments", "--for is how long: 30m, 2h or 1d.")
          until = Date.now() + Number(m[1]) * (/^d/i.test(m[2]!) ? 86_400_000 : /^h/i.test(m[2]!) ? 3_600_000 : 60_000)
        } else if (typeof flags.until === "string") {
          const r = resetFromText(`resets ${flags.until.trim()}`)
          if (!r)
            throw new ArcoError("invalid_arguments", "--until is a time to come: 5pm, 17:30, Mon 9am or Dec 9, 9am.")
          until = r.at
        }
        const s: SessionInfo = await c.request("session.snooze", { id, until })
        out(json, { session: s }, () =>
          until ? `${s.id} is snoozed until ${clockAt(until)}; it wakes early if it needs you.` : `${s.id} is back.`,
        )
        return 0
      }
      case "clean": {
        const r = await c.request("clean", {
          dryRun: Boolean(flags["dry-run"]),
          repoPath: flags.here ? process.cwd() : undefined,
        })
        const size = (b: number | null) =>
          b === null
            ? "?"
            : b >= 1e9
              ? `${(b / 1e9).toFixed(1)} GB`
              : b >= 1e6
                ? `${Math.round(b / 1e6)} MB`
                : `${Math.round(b / 1e3)} KB`
        out(json, r, () => {
          const lines: string[] = []
          if (r.go.length) {
            lines.push(
              `${r.dryRun ? "Would remove" : "Removed"} ${r.go.length} finished ${r.go.length === 1 ? "worktree" : "worktrees"} (${size(r.bytes)}):`,
            )
            lines.push(
              boxTable(
                r.go.map((g: any) => [
                  g.id,
                  g.title,
                  g.why,
                  size(g.bytes),
                  g.deleteBranch ? "branch too" : "branch kept",
                ]),
                ["ID", "TASK", "WHY", "SIZE", "BRANCH"],
              ),
            )
          } else lines.push("Nothing finished to clean up.")
          if (r.keep.length) {
            lines.push(`Kept ${r.keep.length}, with work not committed:`)
            lines.push(
              boxTable(
                r.keep.map((k: any) => [k.id, k.title, k.why]),
                ["ID", "TASK", "WHY"],
              ),
            )
          }
          if (r.dryRun && r.go.length) lines.push("Remove them: arco clean")
          return lines.join("\n")
        })
        return 0
      }
      case "done": {
        const id = rest[0] ?? process.env.ARCO_SESSION_ID
        if (!id)
          throw new ArcoError(
            "missing_argument",
            "Which session? Pass its id (or run this from inside an arco session).",
            "arco ls",
          )
        const s = await c.request("session.done", { id, summary: flagText(flags, "summary"), done: !flags.undo })
        out(json, { session: s }, () => `${s.id} marked ${s.done ? "done" : "not done"}`)
        return 0
      }
      case "schedules": {
        if (rest[0] === "run") {
          if (!rest[1])
            throw new ArcoError("missing_argument", "Which schedule? arco schedules lists them.", "arco schedules")
          const r = await c.request("schedule.run", { name: rest[1], cwd: process.cwd() })
          out(
            json,
            r,
            () =>
              `${r.name} started: ${r.kind} ${r.id}${r.kind === "session" ? `\n  attach: arco attach ${r.id}` : `\n  follow: arco runs ${r.id}`}`,
          )
          return 0
        }
        const list: any[] = await c.request("schedule.list", { cwd: process.cwd() })
        out(json, { schedules: list }, () =>
          list.length
            ? boxTable(
                list.map((s) => [
                  s.name,
                  s.every,
                  s.error
                    ? `error: ${s.error}`
                    : s.watched
                      ? s.next
                        ? clockAt(s.next)
                        : "-"
                      : "not in a saved project",
                  s.last ? `${ago(s.last)} ago` : "never",
                  s.runs.slice(0, 60),
                ]),
                ["SCHEDULE", "EVERY", "NEXT", "LAST", "RUNS"],
              ) +
              "\nOnly saved projects' schedules run by themselves (arco project add). Now: arco schedules run <name>"
            : 'No schedules. Add one to arco.toml:\n[[schedules]]\nname = "deps"\nevery = "day 03:00"\nprompt = "Update the dependencies, run the tests, and open a pull request if they pass"',
        )
        return 0
      }
      case "scripts": {
        const r = await c.request("script.list", { cwd: process.cwd(), id: flagText(flags, "session") })
        const names = Object.keys(r.scripts)
        out(json, r, () =>
          names.length
            ? `${boxTable(
                names.map((n) => [n, r.scripts[n] ?? ""]),
                ["SCRIPT", "RUNS"],
              )}\nRun one: arco script <name>  (dashboard: !)`
            : `No [scripts] in ${r.repo ? `${r.repo}/arco.toml` : "arco.toml"}. Add some:\n[scripts]\ndev = "bun run dev"\ntest = "bun test"`,
        )
        return 0
      }
      case "script": {
        const name = rest[0]
        if (!name) throw new ArcoError("missing_argument", "Which script? arco scripts lists them.", "arco scripts")
        const s: SessionInfo = await c.request("script.run", {
          name,
          id: flagText(flags, "session"),
          cwd: process.cwd(),
          cols: process.stdout.columns,
          rows: process.stdout.rows,
        })
        out(json, { session: s }, () => `${s.id}  ${s.title}\n  attach: arco attach ${s.id}`)
        return 0
      }
      case "queue": {
        const [id, ...words] = rest
        if (!id) throw new ArcoError("missing_argument", "Which session? Pass its id.", "arco ls")
        const remove = flags.rm === undefined ? undefined : Number(flags.rm)
        if (remove !== undefined && !Number.isInteger(remove))
          throw new ArcoError("invalid_arguments", "--rm takes the message's number in the queue: 1, 2…")
        const r = await c.request("session.queue", {
          id,
          text: words.join(" ") || undefined,
          remove,
          clear: Boolean(flags.clear),
        })
        out(json, r, () =>
          [
            r.sent ? `Sent to ${id} at once: it was waiting.` : "",
            r.queue.length
              ? r.queue.map((t: string, k: number) => `${k + 1}. ${t}`).join("\n")
              : r.sent
                ? ""
                : `${id}'s queue is empty.`,
          ]
            .filter(Boolean)
            .join("\n"),
        )
        return 0
      }
      case "turns": {
        const id = rest[0]
        if (!id) throw new ArcoError("missing_argument", "Which session? Pass its id.", "arco ls")
        if (rest[1] !== undefined) {
          const d = await c.request("session.turnDiff", { id, n: Number(rest[1]), file: flagText(flags, "file") })
          if (json) out(true, d, () => "")
          else if (flags.stat)
            out(
              false,
              d,
              () =>
                d.files
                  .map((f: any) => `${f.status} ${f.path}  +${f.additions ?? "?"} -${f.deletions ?? "?"}`)
                  .join("\n") || "No changes",
            )
          else process.stdout.write(d.patch || "No changes\n")
          return 0
        }
        const turns: any[] = await c.request("session.turns", { id })
        out(json, { turns }, () =>
          turns.length
            ? boxTable(
                turns.map((t) => [
                  String(t.n),
                  ago(t.at),
                  t.files === null ? "" : `${t.files} ${t.files === 1 ? "file" : "files"}`,
                  t.files === null ? "" : `+${t.plus} -${t.minus}`,
                  t.note ?? "",
                ]),
                ["TURN", "AGO", "CHANGED", "LINES", "NOTE"],
              ) + `\nOne turn's diff: arco turns ${id} <n>   back to after a turn: arco rewind ${id} <n>`
            : `${id} has no checkpoints yet: one is taken when its agent starts and after each turn.`,
        )
        return 0
      }
      case "rewind": {
        const [id, n] = rest
        if (!id || n === undefined || !/^\d+$/.test(n))
          throw new ArcoError("missing_argument", "Usage: arco rewind <id> <turn>", id ? `arco turns ${id}` : "arco ls")
        const r = await c.request("session.rewind", { id, n: Number(n), tell: !flags.quiet })
        out(json, r, () =>
          [
            `${id}'s files are back as they were after turn ${r.to}: ${r.restored.length} restored, ${r.deleted.length} removed.`,
            r.told ? "Its agent was told." : "",
            r.saved !== null ? `Undo: arco rewind ${id} ${r.saved}` : "",
          ]
            .filter(Boolean)
            .join("\n"),
        )
        return 0
      }
      case "diff": {
        if (!rest[0]) throw new ArcoError("missing_argument", "Which session? Pass its id.", "arco ls")
        const d = await c.request("session.diff", { id: rest[0], file: flagText(flags, "file") })
        if (json) out(true, d, () => "")
        else if (flags.stat)
          out(
            false,
            d,
            () =>
              d.files
                .map((f: any) => `${f.status} ${f.path}  +${f.additions ?? "?"} -${f.deletions ?? "?"}`)
                .join("\n") || "No changes",
          )
        else process.stdout.write(d.patch ? d.patch + "\n" : "No changes\n")
        return 0
      }
      case "conflicts": {
        const reports = await c.request("conflicts.scan", { repoPath: flagText(flags, "repo") })
        out(json, { reports }, () => {
          const lines: string[] = []
          for (const r of reports) {
            lines.push(`${r.repoPath}`)
            if (!r.overlaps.length && !r.conflicts.length && !r.baseConflicts.length && !r.shared?.length)
              lines.push("  no overlapping changes")
            for (const sh of r.shared ?? [])
              lines.push(
                `  ⚠ ${sh.sessions.join(", ")} are all editing ${sh.path} directly (same checkout, no isolation)`,
              )
            for (const o of r.overlaps) lines.push(`  ! ${o.path}  changed by ${o.sessions.join(", ")}`)
            for (const x of r.conflicts) lines.push(`  ✗ ${x.a} × ${x.b} will conflict in ${x.files.join(", ")}`)
            for (const b of r.baseConflicts)
              lines.push(`  ✗ ${b.session} conflicts with ${b.baseRef} in ${b.files.join(", ")}`)
            for (const e of r.errors) lines.push(`  ? ${e.session}: ${e.message}`)
          }
          return lines.join("\n") || "No sessions in git repositories."
        })
        return 0
      }
      case "hooks": {
        const sub = (rest[0] ?? "status") as "status" | "install" | "uninstall"
        if (!["status", "install", "uninstall"].includes(sub))
          throw new ArcoError("unknown_command", `Unknown command arco hooks ${sub}.`, "arco hooks status")
        if (flags.agent === "codex") {
          // Codex: arco gives its hooks to its own sessions, once the account trusts them in Codex.
          if (sub === "uninstall") {
            throw new ArcoError(
              "invalid_arguments",
              "arco doesn't change what Codex trusts. Turn arco's hooks off in Codex's /hooks; arco then follows Codex as before.",
            )
          }
          const words: Record<string, string> = {
            trusted: "✓ trusts arco's hooks: exact status",
            untrusted: "not reviewed yet",
            changed: "trusts an earlier form of arco's hooks: review them again",
            disabled: "arco's hooks are turned off in /hooks",
          }
          const line = (f: any) =>
            `${f.account.padEnd(18)} ${f.error ? `✗ ${f.error}` : (words[f.state] ?? f.state)}\n${"".padEnd(19)}${f.file}`
          if (sub === "status") {
            const accounts: any[] = await c.request("codexhooks.status", {
              account: flagText(flags, "account") ?? null,
            })
            const hint = accounts.some((f) => f.state !== "trusted")
              ? `\n\nTrust them once per account: arco hooks install --agent codex${flags.account ? ` --account ${flags.account}` : ""}`
              : ""
            out(json, { agent: "codex", accounts }, () => accounts.map(line).join("\n") + hint)
            return 0
          }
          const r = await c.request("codexhooks.review", { account: flagText(flags, "account") ?? null })
          if (!r.session) {
            out(json, r, () => `${r.account} already trusts arco's hooks.`)
            return 0
          }
          const session = r.session
          if (process.stdout.isTTY && !json) {
            process.stderr.write(
              `Codex opens on its review of arco's hooks: trust them (Trust all and continue), and it closes.\n`,
            )
            await attach(session.id)
            const [after] = await c.request("codexhooks.status", { account: r.account })
            if (!after) return 1
            process.stdout.write(`${line(after)}\n`)
            return after.state === "trusted" ? 0 : 1
          }
          out(
            json,
            r,
            () => `Codex's review of arco's hooks is open in session ${session.id}: arco attach ${session.id}`,
          )
          return 0
        }
        const configAgent = flagText(flags, "agent")
        if (configAgent !== undefined) {
          // agy and grok: arco's entries in their own config files (sessions add them as they start).
          const files: { file: string; state: string; changed: boolean; error?: string | null }[] = await c.request(
            `agentconfig.${sub}`,
            { agent: configAgent },
          )
          const words: Record<string, string> = {
            installed: "✓ arco's entry is in place",
            stale: "arco's entry runs another arco (arco hooks install --agent " + flags.agent + ")",
            missing: "no arco entry",
            invalid: "✗",
          }
          out(json, { agent: flags.agent, files }, () =>
            files
              .map(
                (f) =>
                  `${words[f.state] ?? f.state}${f.error ? ` ${f.error}` : ""}${f.changed ? " (changed)" : ""}\n  ${f.file}`,
              )
              .join("\n"),
          )
          return files.some((f) => f.state === "invalid") ? 1 : 0
        }
        const files: any[] = await c.request(`hooks.${sub}`, { account: flagText(flags, "account") ?? null })
        out(json, { files }, () =>
          files
            .map((f) => {
              const state = f.error
                ? `✗ ${f.error}`
                : f.installed.length
                  ? `✓ ${f.installed.length} hooks${f.stale.length ? ` (${f.stale.length} point at another arco: arco hooks install)` : ""}`
                  : "not installed"
              const extra = [f.others ? `${f.others} of your own hooks kept` : "", f.backup ? `backup ${f.backup}` : ""]
                .filter(Boolean)
                .join(", ")
              return `${f.account.padEnd(18)} ${state}${extra ? `  (${extra})` : ""}\n${"".padEnd(19)}${f.file}`
            })
            .join("\n"),
        )
        return 0
      }
      case "init": {
        const r = await c.request("project.init", {
          cwd: process.cwd(),
          write: Boolean(flags.write),
          agent: flagAgent(flags, "agent") ?? null,
          model: flagText(flags, "model") ?? null,
        })
        out(json, r, () =>
          [
            r.created.length ? `Created: ${r.created.join(", ")}` : "Everything was already here.",
            r.kept.length ? `Kept as it was: ${r.kept.join(", ")}` : "",
            ...r.notes.map((n: string) => `- ${n}`),
            r.session
              ? `An agent is writing AGENTS.md in ${r.session.id}: arco attach ${r.session.id}`
              : r.created.includes("AGENTS.md")
                ? "AGENTS.md is a first draft: arco init --write has an agent fill it in from the code."
                : "",
            "Next: arco skills suggest",
          ]
            .filter(Boolean)
            .join("\n"),
        )
        return 0
      }
      case "plugins": {
        const sub = rest[0] ?? "ls"
        const cwd = process.cwd()
        const agentsOf = (v: unknown) =>
          typeof v === "string"
            ? v
                .split(",")
                .map((x) => x.trim())
                .filter(Boolean)
            : null
        const resultLine = (r: any) =>
          `  ${r.ok ? "✓" : "✗"} ${r.account ? `${r.agent} (${r.account})` : r.agent}: ${r.detail}`
        if (sub === "ls" || sub === "list") {
          const r = await c.request("plugins.list", { cwd })
          out(json, r, () => {
            const lines: string[] = []
            for (const a of r.agents) {
              if (!a.installed) continue
              for (const h of a.homes) {
                const who = h.account ? `${a.agent} (${h.account})` : a.agent
                lines.push(
                  h.plugins === null
                    ? `${who}: can't tell (${h.error})`
                    : `${who}: ${h.plugins.map((x: any) => `${x.id}${x.enabled === false ? " (off)" : ""}`).join(", ") || "none"}`,
                )
              }
            }
            if (r.project)
              lines.push(
                "",
                `This project (arco.toml): ${r.project.plugins.map((x: any) => `${x.plugin} from ${x.source}`).join(", ") || "none"}`,
              )
            return lines.join("\n")
          })
          return 0
        }
        if (sub === "add") {
          const spec = rest[1]
          if (!spec)
            throw new ArcoError(
              "missing_argument",
              "Usage: arco plugins add <owner/repo | URL | folder> [--plugin p] [--agent a,b] [--project]",
              "arco plugins add GoogleChrome/modern-web-guidance",
            )
          const r = await c.request("plugins.add", {
            spec,
            cwd,
            plugin: flagText(flags, "plugin") ?? null,
            agents: agentsOf(flags.agent),
            project: Boolean(flags.project),
          })
          if (!r.results.some((x: any) => x.ok))
            throw new ArcoError(
              "not_installed",
              r.results.length
                ? r.results.map((x: any) => `${x.agent}: ${x.detail}`).join("\n")
                : `No agent here takes ${r.source}'s plugins.`,
            )
          out(json, r, () =>
            [
              `${r.plugin} from ${r.source}:`,
              ...r.results.map(resultLine),
              r.recorded ? "Recorded in arco.toml: commit it, and teammates run arco plugins sync" : "",
            ]
              .filter(Boolean)
              .join("\n"),
          )
          return 0
        }
        if (sub === "rm" || sub === "remove") {
          const name = rest[1]
          if (!name)
            throw new ArcoError(
              "missing_argument",
              "Usage: arco plugins rm <plugin> [--agent a] [--project]",
              "arco plugins ls",
            )
          const r = await c.request("plugins.remove", {
            cwd,
            name,
            agents: agentsOf(flags.agent),
            project: Boolean(flags.project),
          })
          out(
            json,
            r,
            () =>
              [
                ...r.results.filter((x: any) => x.detail !== "not installed").map(resultLine),
                r.unrecorded ? "Taken out of arco.toml" : "",
              ]
                .filter(Boolean)
                .join("\n") || `${name} isn't installed for any agent here.`,
          )
          return 0
        }
        if (sub === "sync") {
          const r = await c.request("plugins.sync", { cwd })
          out(
            json,
            r,
            () =>
              r.results.map((x: any) => `${x.plugin}: ${resultLine(x).trim()}`).join("\n") ||
              "Every plugin in arco.toml is here already.",
          )
          return r.results.some((x: any) => !x.ok) ? 1 : 0
        }
        throw new ArcoError("unknown_command", `Unknown command arco plugins ${sub}.`, "arco plugins ls")
      }
      case "skills": {
        const sub = rest[0] ?? "ls"
        const global = Boolean(flags.global || flags.g)
        const cwd = process.cwd()
        const listOf = (v: unknown) =>
          typeof v === "string"
            ? v
                .split(",")
                .map((x) => x.trim())
                .filter(Boolean)
            : []
        const linksOf = (s: any) => {
          const ok = s.links.filter((l: any) => l.ok).map((l: any) => (l.account ? `${l.agent}:${l.account}` : l.agent))
          const bad = s.links
            .filter((l: any) => !l.ok)
            .map((l: any) => (l.account ? `${l.agent}:${l.account}` : l.agent))
          return [ok.length ? `linked for ${ok.join(", ")}` : "", bad.length ? `no link for ${bad.join(", ")}` : ""]
            .filter(Boolean)
            .join("; ")
        }
        const skillLine = (s: any) => {
          const from = s.source
            ? `${s.source}${s.commit ? ` @${String(s.commit).slice(0, 7)}` : ""}`
            : "not from a source"
          const state = s.state === "tracked" ? "" : `  [${s.state}]`
          const desc = s.description ? `\n${"".padEnd(4)}${String(s.description).slice(0, 110)}` : ""
          return `  ${s.name.padEnd(30)} ${from}${state}${desc}`
        }
        const linkLines = (l: any): string[] => {
          if (!l) return []
          const words: Record<string, string> = {
            linked: "linked",
            symlink: "junction made a symlink",
            copy: "a copy of the skill made a link",
            "from-git": "link from git restored",
          }
          const done = l.changes.filter((c: any) => c.what !== "left")
          const lines = done.map((c: any) => `  ${c.name.padEnd(30)} ${words[c.what]}`)
          if (l.gitSymlinks === "turned on")
            lines.push("Git checks symlinks out as symlinks in this repository now (core.symlinks).")
          if (done.some((c: any) => c.what === "symlink" || c.what === "copy" || c.what === "from-git"))
            lines.push("Commit .claude/skills to share the links.")
          for (const c of l.changes.filter((c: any) => c.what === "left" && c.needsSymlinks))
            lines.push(`${c.name}: ${c.detail}`)
          return lines.length ? ["Links for Claude Code:", ...lines] : []
        }
        const auditWord = (a: any) =>
          !a
            ? ""
            : a.status === "pass"
              ? "audits pass"
              : a.status === "warn"
                ? "audit warnings"
                : a.status === "fail"
                  ? "FAILED an audit"
                  : "not audited"
        if (sub === "ls" || sub === "list") {
          const r = await c.request("skills.list", { cwd })
          const shown = { global: flags.project ? [] : r.global, project: global ? null : r.project }
          out(json, shown, () => {
            const parts: string[] = []
            if (shown.project)
              parts.push(
                `This project (${path.join(shown.project.root, ".agents", "skills")}):\n${shown.project.skills.map(skillLine).join("\n") || "  none yet: arco skills add <owner/repo>"}`,
              )
            if (!flags.project)
              parts.push(
                `This machine (~/.agents/skills):\n${shown.global.map(skillLine).join("\n") || "  none yet: arco skills add <owner/repo> -g"}`,
              )
            return parts.join("\n\n")
          })
          return 0
        }
        if (sub === "add") {
          const spec = rest[1]
          if (!spec)
            throw new ArcoError(
              "missing_argument",
              "Usage: arco skills add <owner/repo | URL | folder> [--skill a,b | --all | --list] [-g]",
              "arco skills add anthropics/skills --list",
            )
          if (flags.list) {
            const l = await c.request("skills.inspect", { spec, cwd, ref: flagText(flags, "ref") ?? null })
            out(json, l, () =>
              [
                `${l.source}${l.commit ? ` @${String(l.commit).slice(0, 7)}` : ""}: ${l.skills.length} skill${l.skills.length === 1 ? "" : "s"}`,
              ]
                .concat(
                  l.skills.map(
                    (s: any) =>
                      `  ${s.name.padEnd(30)} ${auditWord(s.audit)}${s.internal ? " (internal)" : ""}\n${"".padEnd(4)}${String(s.description).slice(0, 110)}`,
                  ),
                )
                .join("\n"),
            )
            return 0
          }
          const r = await c.request("skills.add", {
            spec,
            cwd,
            global,
            names: listOf(flags.skill),
            all: Boolean(flags.all),
            force: Boolean(flags.force),
            ref: flagText(flags, "ref") ?? null,
          })
          if (!r.installed.length && r.skipped.length) {
            throw new ArcoError("not_installed", r.skipped.map((x: any) => `${x.name}: ${x.reason}`).join("\n"))
          }
          out(json, r, () => {
            const lines = r.installed.map(
              (s: any) =>
                `Installed ${s.name} (${s.scope === "global" ? "this machine" : "this project"}, ${auditWord(r.audits[s.name])})${linksOf(s) ? `: ${linksOf(s)}` : ""}`,
            )
            for (const x of r.skipped) lines.push(`Skipped ${x.name}: ${x.reason}`)
            if (r.installed.some((s: any) => s.scope === "project"))
              lines.push(
                "Commit .agents/skills and skills-lock.json to share them; a clone gets them with: arco skills restore",
              )
            for (const n of r.notes ?? []) lines.push(`- ${n}`)
            return lines.join("\n")
          })
          return 0
        }
        if (sub === "rm" || sub === "remove") {
          const names = rest.slice(1)
          if (!names.length)
            throw new ArcoError("missing_argument", "Usage: arco skills rm <name...> [-g]", "arco skills ls")
          const r = await c.request("skills.remove", { cwd, global, names })
          if (!r.removed.length)
            throw new ArcoError(
              "not_found",
              `No skill ${r.notFound.join(", ")} ${global ? "on this machine" : "in this project"}.`,
              global ? "arco skills ls -g" : "arco skills ls",
            )
          out(json, r, () =>
            [
              `Removed ${r.removed.join(", ")}`,
              ...(r.notFound.length ? [`Not found: ${r.notFound.join(", ")}`] : []),
            ].join("\n"),
          )
          return 0
        }
        if (sub === "check") {
          const u: any[] = await c.request("skills.check", {
            cwd,
            global,
            project: Boolean(flags.project),
            names: rest.slice(1),
          })
          const words: Record<string, string> = {
            current: "up to date",
            update: "update available",
            modified: "changed here",
            unknown: "can't tell",
          }
          out(
            json,
            { skills: u },
            () =>
              u.map((x) => `  ${x.name.padEnd(30)} ${words[x.status]}${x.note ? ` (${x.note})` : ""}`).join("\n") ||
              "No skills from a source to check.",
          )
          return 0
        }
        if (sub === "update") {
          const r = await c.request("skills.update", {
            cwd,
            global,
            project: Boolean(flags.project),
            names: rest.slice(1),
            force: Boolean(flags.force),
          })
          out(
            json,
            r,
            () =>
              [
                ...r.updated.map(
                  (s: any) => `Updated ${s.name} to ${String(s.commit ?? "").slice(0, 7) || "its latest"}`,
                ),
                ...r.skipped.map((x: any) => `Skipped ${x.name}: ${x.reason}`),
              ].join("\n") || "All up to date.",
          )
          return 0
        }
        if (sub === "restore") {
          const r = await c.request("skills.restore", { cwd, force: Boolean(flags.force) })
          out(json, r, () =>
            [
              r.restored.length
                ? `Installed ${r.restored.join(", ")} as skills-lock.json pins them`
                : "Every skill in skills-lock.json is here",
              ...linkLines(r.links),
              ...r.problems.map((x: any) => `${x.name}: ${x.reason}`),
            ].join("\n"),
          )
          return r.problems.length ? 1 : 0
        }
        if (sub === "links") {
          const r = await c.request("skills.links", { cwd, enable: Boolean(flags.enable) })
          out(json, r, () => {
            const lines: string[] = []
            if (r.kind === "symlink")
              lines.push(
                r.platform === "win32"
                  ? "Links: symlinks (Developer Mode is on), which git shares as links."
                  : "Links: symlinks, which git shares as links.",
              )
            else {
              lines.push(
                `Links: junctions. Windows makes symlinks only with Developer Mode${r.developerMode ? ", which is on, but making one still failed (an organization's policy can block it)" : ", which is off"}.`,
              )
              lines.push(
                "Git can't share a junction, so arco keeps them out of git on this machine (.git/info/exclude); a teammate's clone makes its own with arco skills restore.",
              )
            }
            if (r.project) lines.push(...linkLines(r.project))
            if (r.opened) {
              lines.push(
                "Opened Windows Settings (System > Advanced > For developers). Turn on Developer Mode there; Windows asks you to confirm, and it needs an administrator.",
              )
              lines.push("Next: arco skills links")
            } else if (r.kind === "junction" && r.platform === "win32") lines.push("Next: arco skills links --enable")
            return lines.join("\n")
          })
          return 0
        }
        const hitLine = (h: any) => {
          const tags = [h.official ? "official" : "", h.installs != null ? `${formatCount(h.installs)} installs` : ""]
            .filter(Boolean)
            .join(", ")
          return `  ${h.id.padEnd(48)} ${tags}${h.description ? `\n${"".padEnd(4)}${String(h.description).slice(0, 110)}` : ""}`
        }
        if (sub === "search") {
          const query = rest.slice(1).join(" ").trim()
          if (!query)
            throw new ArcoError("missing_argument", "Usage: arco skills search <words>", "arco skills search react")
          const r = await c.request("skills.search", { query, online: flags.online !== false })
          out(json, r, () =>
            [
              r.hits.map(hitLine).join("\n") || `No skills match "${query}".`,
              ...r.notes.map((n: string) => `(${n})`),
              r.hits.length ? `\nAdd one: arco skills add <owner/repo/name>` : "",
            ]
              .filter(Boolean)
              .join("\n"),
          )
          return 0
        }
        if (sub === "suggest") {
          const r = await c.request("skills.suggest", { cwd, online: flags.online !== false })
          out(json, r, () =>
            [
              `Built with: ${r.signals.map((x: any) => x.topic).join(", ") || "nothing arco recognised"}`,
              "",
              r.suggestions
                .map((h: any) => `${hitLine(h)}\n${"".padEnd(4)}because ${h.reasons.join("; ")}`)
                .join("\n") || "Nothing to suggest that isn't here already.",
              ...r.notes.map((n: string) => `(${n})`),
              r.suggestions.length ? "\nAdd one: arco skills add <owner/repo/name>" : "",
            ]
              .filter((x) => x !== "")
              .join("\n"),
          )
          return 0
        }
        if (sub === "news") {
          const r = await c.request("skills.news", { cwd, markSeen: true })
          out(json, r, () => {
            const lines: string[] = []
            if (r.updates.length)
              lines.push(
                "Updates for installed skills (arco skills update):",
                ...r.updates.map(
                  (u: any) =>
                    `  ${u.name} (${u.scope === "global" ? "this machine" : "this project"}) from ${u.source}`,
                ),
              )
            if (r.skills.length)
              lines.push(
                `${lines.length ? "\n" : ""}New in the catalogs:`,
                ...r.skills
                  .slice(0, 40)
                  .map((x: any) => `  ${`${x.source}/${x.name}`.padEnd(48)} ${String(x.description).slice(0, 70)}`),
              )
            return lines.join("\n") || "Nothing new since you last looked."
          })
          return 0
        }
        if (sub === "refresh") {
          const r = await c.request("skills.refresh", { force: Boolean(flags.force) })
          const failed = r.catalogs.filter((x: any) => x.error)
          out(json, r, () =>
            [
              `Read ${r.catalogs.length - failed.length} catalogs: ${r.skills} skills.`,
              ...failed.map((x: any) => `  ${x.source}: ${x.error}`),
            ].join("\n"),
          )
          return 0
        }
        if (sub === "catalogs") {
          const op = rest[1]
          if (op === "add" || op === "rm" || op === "remove") {
            const source = rest[2]
            if (!source)
              throw new ArcoError(
                "missing_argument",
                `Usage: arco skills catalogs ${op} <owner/repo | git URL>`,
                "arco skills catalogs",
              )
            if (op === "add") {
              const r = await c.request("skills.catalogs.add", { source })
              out(
                json,
                r,
                () => `Added ${source}${r.error ? ` (couldn't read it: ${r.error})` : `: ${r.count} skills`}`,
              )
              return 0
            }
            const r = await c.request("skills.catalogs.remove", { source })
            out(json, r, () => `Removed ${source} from the catalogs`)
            return 0
          }
          const r = await c.request("skills.catalogs")
          out(json, r, () =>
            r.catalogs
              .map(
                (x: any) =>
                  `  ${x.source.padEnd(36)} ${x.official ? (x.owner ?? "official") : "yours"}  ${x.error ? `✗ ${x.error}` : x.indexedAt ? `${x.count} skills` : "not read yet"}`,
              )
              .join("\n"),
          )
          return 0
        }
        if (sub === "scout") {
          const s = await c.request("skills.scout", {
            cwd,
            agent: flagAgent(flags, "agent"),
            model: flagText(flags, "model"),
          })
          out(
            json,
            { session: s },
            () =>
              `Scouting in ${s.id} (${s.agent}${s.meta.model ? `, ${s.meta.model}` : ""}, read-only). Its findings: arco result ${s.id}   watch it: arco attach ${s.id}`,
          )
          return 0
        }
        throw new ArcoError("unknown_command", `Unknown command arco skills ${sub}.`, "arco skills ls")
      }
      case "pipelines": {
        const list: any[] = await c.request("pipeline.list", { cwd: process.cwd() })
        out(json, { pipelines: list }, () =>
          list
            .map((p) => {
              const steps = p.steps.map((s: any) =>
                s.review
                  ? `${s.id}(review ${s.review})`
                  : s.apply
                    ? `${s.id}(apply ${s.apply}${s.when ? `, if ${s.when}` : ""})`
                    : s.merge
                      ? `${s.id}(merge ${s.merge}${s.when ? `, if ${s.when}` : ""})`
                      : `${s.id}(${(s.agents ?? [s.agent ?? "default agent"]).join("+")})`,
              )
              return `${p.name.padEnd(12)} ${p.source.padEnd(10)} ${p.error ? `✗ ${p.error}` : steps.join(" → ")}${p.description ? `\n${"".padEnd(24)}${p.description}` : ""}`
            })
            .join("\n"),
        )
        return 0
      }
      case "run": {
        const [pipeline, ...words] = rest
        if (!pipeline || !words.length)
          throw new ArcoError("missing_argument", 'Usage: arco run <pipeline> "<task>"', "arco pipelines")
        const run = await c.request("run.start", { pipeline, task: words.join(" "), cwd: process.cwd() })
        out(
          json,
          { run },
          () =>
            `${run.id}  ${run.pipeline} started: ${run.steps.map((s: any) => `${s.id} ${s.status}`).join(", ")}\n  follow it: arco runs ${run.id}`,
        )
        return 0
      }
      case "runs": {
        if (rest[0] === "stop") {
          if (!rest[1]) throw new ArcoError("missing_argument", "Which run?", "arco runs")
          const run = await c.request("run.stop", { id: rest[1] })
          out(json, { run }, () => `${run.id} ${run.status}`)
          return 0
        }
        if (rest[0]) {
          const run = await c.request("run.get", { id: rest[0] })
          const glyph: Record<string, string> = { pending: "·", running: "●", done: "✓", skipped: "–", failed: "✗" }
          out(json, { run }, () =>
            [
              `${run.id}  ${run.pipeline}  ${run.status}  ${ago(run.createdAt)} ago`,
              `task: ${run.task.split("\n")[0]}`,
              ...run.steps.map((s: any) => {
                const verdicts = Object.values(s.verdicts ?? {})
                return `  ${glyph[s.status] ?? "?"} ${s.id.padEnd(12)} ${s.status.padEnd(8)} ${s.sessions.join(" ")}${verdicts.length ? `  verdict ${verdicts.join(", ")}` : ""}${s.note ? `  (${s.note})` : ""}`
              }),
            ].join("\n"),
          )
          return 0
        }
        const runs: any[] = await c.request("run.list")
        out(json, { runs }, () =>
          runs.length
            ? table(
                runs.map((r) => [
                  r.id,
                  r.pipeline,
                  r.status,
                  r.steps.map((s: any) => `${s.id}:${s.status}`).join(" "),
                  ago(r.createdAt),
                  r.task.split("\n")[0].slice(0, 60),
                ]),
                ["RUN", "PIPELINE", "STATUS", "STEPS", "AGE", "TASK"],
              )
            : 'No pipeline runs yet. Start one: arco run review "fix the flaky test"',
        )
        return 0
      }
      case "usage": {
        let repoPath: string | null = flags.repo ? String(flags.repo) : null
        if (flags.here) repoPath = (await c.request("repo.info", { cwd: process.cwd() })).repoPath
        const u: UsageSummary = await c.request("usage.summary", { repoPath })
        out(json, u, () => {
          const src = (r: UsageRow) =>
            [r.tokensSource, r.costSource].filter((x, i, a) => x !== "unknown" && a.indexOf(x) === i).join("/") ||
            "unknown"
          const lines = [
            table(
              [
                ...u.providers.map((r) => [
                  r.key,
                  String(r.sessions),
                  formatTokens(r),
                  formatCost(r),
                  src(r),
                  r.models.join(", ") || "-",
                ]),
                ["total", String(u.total.sessions), formatTokens(u.total), formatCost(u.total), src(u.total), ""],
              ],
              ["PROVIDER", "SESSIONS", "TOKENS", "COST", "SOURCE", "MODELS"],
            ),
            "",
            table(
              u.accounts.map((r) => [
                r.key,
                String(r.sessions),
                formatTokens(r),
                formatLimits(r),
                r.limits ? `${r.limitsSource}${r.plan ? `, ${r.plan} plan` : ""}` : "not reported",
              ]),
              ["ACCOUNT", "SESSIONS", "TOKENS", "PLAN LIMITS", "LIMITS SOURCE"],
            ),
          ]
          if (flags.sessions) {
            lines.push(
              "",
              table(
                u.sessions.map((r) => [r.id, r.agent, formatTokens(r), formatCost(r), src(r), r.title]),
                ["SESSION", "AGENT", "TOKENS", "COST", "SOURCE", "TITLE"],
              ),
            )
          }
          const missing = u.total.sessions - u.total.withTokens
          lines.push(
            "",
            `Covers ${u.scope}.`,
            `reported: the agent's own numbers · counted: arco summed the agent's per-message records · estimated: a price-table guess.${missing ? `\n${missing} session${missing > 1 ? "s have" : " has"} no usage records yet, so "≥" totals are lower bounds.` : ""}`,
          )
          return lines.join("\n")
        })
        return 0
      }
      case "merge": {
        if (!rest.length) throw new ArcoError("missing_argument", "Which session? Pass its id.", "arco ls")
        const strategy = flags.squash ? "squash" : flags.ff ? "ff" : "merge"
        const results: any[] = []
        for (const id of rest) {
          const r = await c.request("session.merge", {
            id,
            into: flagText(flags, "into"),
            strategy,
            message: flagText(flags, "message"),
            force: Boolean(flags.force),
          })
          results.push({ id, ...r })
          if (r.status === "conflict") break
        }
        const conflict = results.find((r) => r.status === "conflict")
        const done = results.filter((r) => r.status !== "conflict")
        if (done.length || !conflict) {
          out(json, { results: done }, () =>
            done
              .map((r) =>
                r.status === "merged"
                  ? `${r.id} merged into ${r.target} (${r.fastForward ? "fast-forward" : r.commit.slice(0, 10)})`
                  : `${r.id} is already in ${r.target}`,
              )
              .join("\n"),
          )
        }
        if (conflict)
          throw new ArcoError(
            "merge_conflict",
            `${conflict.id} conflicts with ${conflict.target} in ${conflict.files.join(", ")}; nothing was changed.`,
            `arco sync ${conflict.id}`,
          )
        return 0
      }
      case "stack": {
        if (!rest.length) throw new ArcoError("missing_argument", "Which sessions? Pass their ids.", "arco ls")
        const r = await c.request("session.stack", {
          ids: rest,
          into: flagText(flags, "into"),
          base: flagText(flags, "base"),
          dryRun: Boolean(flags["dry-run"]),
          force: Boolean(flags.force),
        })
        out(json, r, () => {
          const lines: string[] = []
          if (r.created) lines.push(`${r.dryRun ? "Would create" : "Created"} ${r.target} at ${r.created}`)
          if (r.dryRun) lines.push(...r.order.map((id: string, n: number) => `${n + 1}. ${id} merges cleanly`))
          else
            lines.push(
              ...r.merged.map((m: any) =>
                m.status === "merged"
                  ? `${m.id} merged into ${m.target} (${m.fastForward ? "fast-forward" : m.commit.slice(0, 10)})`
                  : `${m.id} is already in ${m.target}`,
              ),
            )
          lines.push(...r.conflicts.map((x: any) => `${x.id} conflicts in ${x.files.join(", ")}`))
          return lines.join("\n") || "Nothing to stack"
        })
        const first = r.conflicts[0]
        if (first && !r.dryRun) {
          throw new ArcoError(
            "merge_conflict",
            `${r.conflicts.map((x: any) => x.id).join(", ")} conflict${r.conflicts.length > 1 ? "" : "s"} with ${r.target}; the rest is stacked.`,
            `arco sync ${first.id} --from ${r.target}`,
          )
        }
        return 0
      }
      case "sync": {
        if (!rest[0]) throw new ArcoError("missing_argument", "Which session? Pass its id.", "arco ls")
        const r = await c.request("session.sync", {
          id: rest[0],
          from: flagText(flags, "from"),
          send: flags.send !== false,
          force: Boolean(flags.force),
        })
        out(json, r, () =>
          r.status === "conflict"
            ? `Conflicts in ${r.files.join(", ")}; ${r.sentToAgent ? "sent to the agent to resolve" : `resolve them in the session: arco attach ${rest[0]}`}`
            : r.status === "merged"
              ? `Brought the base into ${rest[0]} (${r.commit.slice(0, 10)})`
              : `${rest[0]} is up to date`,
        )
        return 0
      }
      case "pr": {
        if (flags.watch || flags.unwatch) {
          if (!rest[0]) throw new ArcoError("missing_argument", "Which session? Pass its id.", "arco ls")
          const s: SessionInfo = await c.request("session.watchPr", { id: rest[0], on: !flags.unwatch })
          const w = s.meta.pr as {
            snapshot: { number: number; url: string; state: string; checks: Record<string, string> } | null
          } | null
          out(json, { session: s.id, pr: w ?? null }, () =>
            flags.unwatch || !w?.snapshot
              ? `${s.id}: not watching its pull request.`
              : `Watching #${w.snapshot.number} (${w.snapshot.url}): ${prState(w.snapshot)}. A failed check, a conflict or a reviewer's comment wakes ${s.agent}.`,
          )
          return 0
        }
        if (!rest[0]) throw new ArcoError("missing_argument", "Which session? Pass its id.", "arco ls")
        const r = await c.request("session.pr", {
          id: rest[0],
          base: flagText(flags, "base"),
          title: flagText(flags, "title"),
          draft: Boolean(flags.draft),
          dryRun: Boolean(flags["dry-run"]),
        })
        out(json, r, () =>
          r.via === "dry-run"
            ? r.commands.map((x: string[]) => x.join(" ")).join("\n")
            : (r.url ?? `Pushed ${r.branch} to ${r.remote}; open a pull request into ${r.base} from there.`),
        )
        return 0
      }
      case "review": {
        if (rest[0] === "apply") {
          if (!rest[1]) throw new ArcoError("missing_argument", "Which review session? Pass its id.", "arco ls")
          await c.request("review.apply", { id: rest[1] })
          out(json, { ok: true }, () => `Sent review ${rest[1]} to its author`)
          return 0
        }
        if (!rest[0]) throw new ArcoError("missing_argument", "Which session should be reviewed?", "arco ls")
        const s: SessionInfo = await c.request("session.review", {
          id: rest[0],
          agent: flagAgentOrAuto(flags, "agent"),
          accountId: flagText(flags, "account") ?? null,
          autoApply: Boolean(flags["auto-apply"]),
          model: flagText(flags, "model", "m"),
        })
        out(json, { session: s }, () => `${s.id}  ${s.agent} reviewing ${rest[0]}  (arco attach ${s.id})`)
        return 0
      }
      case "switch": {
        if (!rest[0]) throw new ArcoError("missing_argument", "Which session? Pass its id.", "arco ls")
        if (
          flags.account === undefined &&
          flags.model === undefined &&
          flags.m === undefined &&
          flags.effort === undefined
        ) {
          throw new ArcoError(
            "missing_argument",
            "Switch to what? Pass --account, --model and/or --effort.",
            `arco switch ${rest[0]} --account <id>`,
          )
        }
        const str = (v: unknown) => (v === undefined ? undefined : String(v))
        const s: SessionInfo = await c.request("session.switch", {
          id: rest[0],
          accountId: str(flags.account),
          model: str(flags.model ?? flags.m),
          effort: str(flags.effort),
          force: Boolean(flags.force),
        })
        const model = typeof s.meta.model === "string" ? s.meta.model : "its default model"
        out(
          json,
          { session: s },
          () =>
            `${s.id}  ${agentLabel(s)} on ${s.accountId ?? "its account"}, ${model}: the conversation goes on\n  attach: arco attach ${s.id}`,
        )
        return 0
      }
      case "handoff": {
        if (!rest[0]) throw new ArcoError("missing_argument", "Which session? Pass its id.", "arco ls")
        const s: SessionInfo = await c.request("session.handoff", {
          id: rest[0],
          agent: flagAgentOrAuto(flags, "agent", "a"),
          accountId: flagText(flags, "account") ?? null,
          model: flagText(flags, "model", "m"),
          transport: flags.acp ? "acp" : undefined,
          approve: flags.approve === "auto" ? "auto" : undefined,
          message: flagText(flags, "message"),
        })
        out(
          json,
          { session: s },
          () =>
            `${s.id}  ${s.agent}${s.accountId ? ` (${s.accountId})` : ""} continues ${rest[0]} in ${s.worktreePath}\n  attach: arco attach ${s.id}`,
        )
        return 0
      }
      case "account":
      case "accounts": {
        const sub = rest[0] ?? "ls"
        if (sub === "ls" || sub === "list") {
          const accounts = await c.request("account.list", { status: true, refresh: Boolean(flags.refresh) })
          out(json, { accounts }, () =>
            table(
              accounts.map((a) => [
                a.id,
                a.isDefault ? "default" : "",
                signedInAs(a.status),
                a.profileDir ?? "(your normal login)",
                String(a.running),
              ]),
              ["ACCOUNT", "", "SIGNED IN", "PROFILE", "RUNNING"],
            ),
          )
          return 0
        }
        if (sub === "add") {
          const gateway = typeof flags.gateway === "string" ? flags.gateway : null
          // A gateway account is named after its gateway unless named otherwise.
          const [provider, label = gateway ?? undefined] = rest.slice(1)
          if (!provider || !label)
            throw new ArcoError(
              "missing_argument",
              "Usage: arco account add <claude|codex|opencode> <label> [--gateway vercel|openrouter]",
            )
          // The daemon checks the provider and gateway, and says which it takes.
          const a: AccountInfo = await c.request("account.add", {
            provider: provider as AccountProvider,
            label,
            inherit: typeof flags.inherit === "boolean" ? flags.inherit : undefined,
            gateway: gateway as Gateway | null,
          })
          out(json, { account: a }, () =>
            a.gateway
              ? `Added ${a.id} (${a.profileDir}). Give it its API key: arco account key ${a.id}`
              : `Added ${a.id} (${a.profileDir}). Sign it in: arco account login ${a.id}`,
          )
          return 0
        }
        if (sub === "key") {
          const id = rest[1]
          if (!id) throw new ArcoError("missing_argument", "Which account?", "arco account ls")
          if (flags.clear) {
            const r: { status: AccountStatus | null } = await c.request("account.logout", { id, cwd: process.cwd() })
            out(json, r, () => `${id}: key forgotten`)
            return 0
          }
          const key = await readSecret(`API key for ${id} (it won't show): `)
          if (!key) throw new ArcoError("missing_argument", "No key given; pipe it in or type it at the prompt.")
          const r: { id: string; store: string; status: AccountStatus } = await c.request("account.setKey", { id, key })
          const where = r.store === "keychain" ? "in the system's credential store" : "in its profile folder"
          out(
            json,
            r,
            () =>
              `${r.id}: key kept ${where}; ${signedInAs(r.status)}${r.status.signedIn === null ? ` (${r.status.source})` : ""}`,
          )
          return 0
        }
        if (sub === "login") {
          if (!rest[1]) throw new ArcoError("missing_argument", "Which account?", "arco account ls")
          const s: SessionInfo = await c.request("account.login", {
            id: rest[1],
            cwd: process.cwd(),
            force: Boolean(flags.force),
          })
          if (process.stdout.isTTY && !json) return attach(s.id)
          out(json, { session: s }, () => `Login running in session ${s.id}: arco attach ${s.id}`)
          return 0
        }
        if (sub === "logout") {
          if (!rest[1]) throw new ArcoError("missing_argument", "Which account?", "arco account ls")
          const r: { session: SessionInfo | null; status: AccountStatus | null } = await c.request("account.logout", {
            id: rest[1],
            cwd: process.cwd(),
          })
          if (r.session && process.stdout.isTTY && !json) return attach(r.session.id)
          out(json, r, () =>
            r.session
              ? `Sign-out running in session ${r.session.id}: arco attach ${r.session.id}`
              : `${rest[1]}: ${signedInAs(r.status ?? undefined)}`,
          )
          return 0
        }
        if (sub === "default" || sub === "rm" || sub === "remove") {
          if (!rest[1]) throw new ArcoError("missing_argument", "Which account?", "arco account ls")
          await c.request(sub === "default" ? "account.default" : "account.remove", {
            id: rest[1],
            deleteProfile: Boolean(flags["delete-profile"]),
          })
          out(json, { ok: true }, () => (sub === "default" ? `${rest[1]} is now the default` : `Removed ${rest[1]}`))
          return 0
        }
        throw new ArcoError("unknown_command", `Unknown command arco account ${sub}.`, "arco --help")
      }
      case "project":
      case "projects": {
        const sub = cmd === "projects" ? "ls" : (rest[0] ?? "ls")
        const agentsIn = (p: ProjectView, sessions: SessionInfo[]) => {
          const mine = sessions.filter((s) => !s.done && isInside(p.path, sessionHome(s)))
          const n = (f: (s: SessionInfo) => boolean) => mine.filter(f).length
          const parts = [
            [n((s) => s.status === "working" || s.status === "starting"), "working"],
            [n((s) => s.status === "waiting" && Boolean(s.attention)), "need you"],
            [n((s) => s.status === "waiting" && !s.attention), "waiting"],
          ] as const
          return (
            parts
              .filter(([k]) => k)
              .map(([k, label]) => `${k} ${label}`)
              .join(" · ") || "-"
          )
        }
        const repoCount = (p: ProjectView) =>
          p.exists ? `${p.repos.length} repo${p.repos.length === 1 ? "" : "s"}` : "folder missing"
        if (sub === "ls" || sub === "list") {
          const [projects, sessions]: [ProjectView[], SessionInfo[]] = await Promise.all([
            c.request("project.list"),
            c.request("session.list"),
          ])
          out(json, { projects }, () =>
            projects.length
              ? table(
                  projects.map((p) => [p.name, repoCount(p), agentsIn(p, sessions), p.path]),
                  ["PROJECT", "REPOS", "AGENTS", "PATH"],
                )
              : "No projects yet. Save one: arco project add <folder> [--name <name>]",
          )
          return 0
        }
        if (sub === "add") {
          const dir = path.resolve(rest[1] ?? process.cwd())
          const r: { project: ProjectView; added: boolean } = await c.request("project.add", {
            path: dir,
            name: typeof flags.name === "string" ? flags.name : undefined,
          })
          out(json, r, () =>
            r.added
              ? `Saved ${r.project.name}: ${r.project.path} (${repoCount(r.project)})`
              : `Already saved as ${r.project.name}`,
          )
          return 0
        }
        if (sub === "rename") {
          const [ref, ...name] = rest.slice(1)
          if (!ref || !name.length)
            throw new ArcoError(
              "missing_argument",
              "Usage: arco project rename <project> <new name>",
              "arco project ls",
            )
          const p: ProjectView = await c.request("project.rename", { id: ref, name: name.join(" ") })
          out(json, { project: p }, () => `Renamed to ${p.name}`)
          return 0
        }
        if (sub === "rm" || sub === "remove") {
          if (!rest[1]) throw new ArcoError("missing_argument", "Which project?", "arco project ls")
          const r: { removed: ProjectInfo } = await c.request("project.remove", { id: rest[1] })
          out(json, r, () => `Removed ${r.removed.name} from arco's projects (its folder and agents are untouched)`)
          return 0
        }
        if (sub === "show") {
          if (!rest[1]) throw new ArcoError("missing_argument", "Which project?", "arco project ls")
          const [projects, sessions]: [ProjectView[], SessionInfo[]] = await Promise.all([
            c.request("project.list"),
            c.request("session.list"),
          ])
          const p = projects.find((x) => x.id === rest[1] || x.name.toLowerCase() === rest[1]!.toLowerCase())
          if (!p) throw new ArcoError("not_found", `No project ${rest[1]}.`, "arco project ls")
          const mine = sessions.filter((s) => isInside(p.path, sessionHome(s)))
          out(json, { project: p, sessions: mine }, () =>
            [
              `${p.name}  ${p.path}${p.exists ? "" : "  (folder missing)"}`,
              p.repos.length
                ? table(
                    p.repos.map((r) => [r.rel === "." ? `. (${p.name})` : r.rel, r.branch ?? "-"]),
                    ["REPO", "BRANCH"],
                  )
                : "No git repositories in it.",
              `Agents: ${agentsIn(p, sessions)}${mine.length ? `  (arco ls lists them)` : ""}`,
            ].join("\n"),
          )
          return 0
        }
        throw new ArcoError("unknown_command", `Unknown command arco project ${sub}.`, "arco --help")
      }
      case "spawn": {
        const parentId = flagText(flags, "parent") ?? process.env.ARCO_SESSION_ID
        if (!parentId)
          throw new ArcoError(
            "missing_argument",
            "Whose sub-agent? Run this inside an arco session, or pass --parent <id>.",
            "arco ls",
          )
        const task = rest.join(" ").trim()
        if (!task) throw new ArcoError("missing_argument", 'What should it do? arco spawn "<task>"')
        const list: SessionInfo[] = await c.request("subagent.start", {
          parentId,
          tasks: [
            {
              task,
              role: flags.build ? "build" : "research",
              title: flagText(flags, "title", "t"),
              type: flagTaskType(flags),
              agent: flagAgent(flags, "agent", "a"),
              model: flagText(flags, "model", "m"),
              effort: flagText(flags, "effort"),
            },
          ],
        })
        const started = formatStarted(list).split("\n\n")[0]
        out(json, { sessions: list }, () => `${started}\n  wait for it: arco wait ${list.map((x) => x.id).join(" ")}`)
        return 0
      }
      case "wait": {
        let parent = flagText(flags, "parent") ?? process.env.ARCO_SESSION_ID
        // Outside a session, the ids say whose sub-agents these are.
        if (!parent && rest[0]) parent = (await c.request("session.get", { id: rest[0] })).parentId ?? undefined
        if (!parent)
          throw new ArcoError(
            "missing_argument",
            "Whose sub-agents? Run this inside an arco session, or pass ids or --parent <id>.",
            "arco ls",
          )
        const timeout = flags.timeout === undefined ? 600 : Number(flags.timeout)
        if (!Number.isFinite(timeout) || timeout <= 0)
          throw new ArcoError("invalid_arguments", "--timeout takes seconds, e.g. --timeout 300.")
        const w: WaitResult = await c.request("subagent.wait", {
          parentId: parent,
          ids: rest.length ? rest : undefined,
          any: Boolean(flags.any),
          timeoutMs: timeout * 1000,
        })
        out(json, w, () => formatWait(w, Infinity))
        return w.timedOut ? 1 : 0
      }
      case "result": {
        if (!rest[0]) throw new ArcoError("missing_argument", "Which sub-agent? Pass its id.", "arco ls")
        const r: ChildReport = await c.request("subagent.result", { id: rest[0], parentId: flagText(flags, "parent") })
        out(json, r, () => formatReport(r))
        return 0
      }
      case "pull": {
        if (!rest[0]) throw new ArcoError("missing_argument", "Which sub-agent? Pass its id.", "arco ls")
        const r: PullResult = await c.request("subagent.pull", { id: rest[0], parentId: flagText(flags, "parent") })
        out(json, r, () => formatPull(rest[0]!, r))
        return r.status === "conflicts" ? 1 : 0
      }
      case "triage": {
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
      case "doctor": {
        const checks: { id: string; label: string; status: string; detail: string; fix: string | null }[] =
          await c.request("doctor", { cwd: process.cwd() })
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
      default:
        throw new ArcoError("unknown_command", `Unknown command ${cmd}.`, "arco --help")
    }
  } finally {
    c.close()
  }
}

const USAGE_REASONS = new Set(["missing_argument", "invalid_arguments", "unknown_command", "unknown_option"])

main(process.argv.slice(2)).then(
  (code) => {
    // main() resolves only when the command is finished (attach and the TUI resolve on detach/quit;
    // `daemon run` never resolves), so exiting here never cuts anything short.
    process.exitCode = code
    setTimeout(() => process.exit(code), 50)
  },
  (e) => {
    const json = process.argv.includes("--json")
    const reason = e instanceof ArcoError ? e.reason : "internal_error"
    let message = e?.message ?? String(e)
    let next = e instanceof ArcoError ? e.next : undefined
    // A daemon started by an older arco keeps running it, and doesn't know newer requests.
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
