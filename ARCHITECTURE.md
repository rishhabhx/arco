# Architecture

This is a map of arco for people changing it: what the parts are, where they live, and the rules they keep. It
names modules rather than linking to them; search for the names.

## Bird's-eye view

arco runs coding agents (Claude Code, Codex, OpenCode, Antigravity, Grok Build, any ACP agent, or a plain shell)
side by side, usually each in its own git worktree, and shows them in one dashboard.

One process per user, the **daemon**, owns every agent's terminal (a PTY). Everything else is a client of it: the
`arco` command, the dashboard, `arco attach` in another terminal, and the hooks agents run. Closing a client never
stops an agent; the daemon keeps them, and after a restart it starts again the ones that were running.

```
 arco (CLI) ─┐                         ┌─ PTY ── claude
 dashboard ──┼── socket ── daemon ─────┼─ PTY ── codex      (each in its own worktree)
 attach ─────┤   (frames)    │         └─ PTY ── opencode …
 agent hooks ┘               ├─ store (SQLite in ~/.arco)
                             └─ agents' own records (read only: status, usage, outside sessions)
```

The daemon also watches the records agents keep on disk, so it can show agents arco didn't start (another terminal,
an editor) and read usage and limits from them.

## Entry points

- `packages/cli/src/main.ts`: the executable's entry. `arco hook …` (run by agents on every prompt and turn) goes to
  `hook.ts`, which loads only the daemon client; everything else goes to `cli.ts`.
- `cli.ts` parses arguments and runs the command from `commands/<area>.ts`, loaded only when it runs. Most commands
  connect to the daemon (starting it if needed) and send it requests.
- `arco daemon run` starts the daemon: `runDaemon` in `packages/core/src/daemon.ts`.
- `arco` with no command opens the dashboard: `runTui` in `packages/tui/src/index.ts`.

## Code map

### packages/core

Everything arco can do. The CLI and the dashboard stay thin.

- `daemon.ts`: the daemon's lifecycle, its connections, and the sessions' state. The rest of its work is in
  `daemon/`, as functions that take the daemon (`notice(d, rt, kind)`):
  - `daemon/handlers/<area>.ts`: one handler per request a client can make, grouped by area (sessions, changes,
    projects, work, accounts, skills).
  - `daemon/processes.ts` starts agents in PTYs and reads their screens. `daemon/hooks.ts` takes what agents'
    hooks report. `daemon/restore.ts` brings sessions back after a restart. The other modules there are named
    for what they do (limits, watching, notices, prs, schedules, queue, review, subagents, conflicts, cleanup).
- `api.ts`: the request contract, as a type. Each method's parameters and result are read from its handler, and
  `ArcoClient.request` is checked against it.
- `protocol.ts` (the framing), `client.ts` (`ArcoClient`), `types.ts` (sessions, accounts, projects).
- `agents/`: how each agent is started and heard from. `adapters.ts` has one adapter per agent (its command line,
  hooks, how to resume); `acp.ts` speaks the Agent Client Protocol; `mcp.ts` gives agents arco's own tools.
- `accounts/`: several logins per agent (profiles), gateway accounts, plan limits, usage, models. `status.ts` asks
  who each is signed in as; `carry.ts` moves a conversation to another account.
- `records/`: agents' own records, read incrementally. `watch.ts` turns them into live sessions (one module per
  agent: `claude.ts`, `codex.ts`, `antigravity.ts`, `opencode.ts`); `activity.ts` counts them for the Activity tab;
  `lines.ts` reads a file a piece at a time.
- `git/`: worktrees, diffs, merges. `coordination/`: reviews, handoffs, sub-agents, pipelines, schedules, pull
  requests, projects. `skills/`: skills and plugins. `terminal/`: PTYs, Windows' ConPTY, answers to terminal
  queries. `platform/`: paths, config, the store, notifications, releases and updates.

### packages/cli

`main.ts` and `cli.ts` as above; `commands/<area>.ts` (sessions, changes, review, subagents, projects, accounts,
skills, system); `attach.ts` (a terminal attached to a session); `acp-bridge.ts` (the terminal of an ACP session).

### packages/tui

`app.tsx` holds the screens (`Root`): the start screen (`splash.tsx`), the home tabs, and a project's dashboard.

- `home/`: the home tabs, one module each (`projects.tsx`, `accounts.tsx`, `skills.tsx`, `activity.tsx`,
  `settings.tsx`), and the tab bar they share (`tabs.tsx`). The Activity tab's views are in `home/activity/`.
- `dashboard.tsx` and `dashboard/`: a project's dashboard. Its state is made of parts (`screen`, `sessions`,
  `layout`, `changes`, `terminal`, `form`) that `dashboard/state.ts` puts together; `keys.ts` says what each key
  does; `view.tsx` draws it from `header`, `sidebar`, `session` (with `diff` and `details`) and `newsession`, with
  the dialogs over it (`switcher`, `prefs`).
- `ui/`: what every screen uses: colours and status looks (`theme.ts`), icons, cards, meters and charts, the
  picker, the wordmark.

A screen with parts follows the daemon's pattern: `x.tsx` is its entry and `x/` holds its parts, each given the
screen's state and doing one thing. The home tabs and the dashboard share code only through `ui/`.

### crates

The Rust side, a Cargo workspace (the root `Cargo.toml`). The daemon is moving here from `packages/core`, held to
`spec/protocol.md` and to the same end-to-end tests (`ARCO_DAEMON_COMMAND`). So far:

- `arco-protocol`: the frames, messages and Windows pipe name, tested against `spec/vectors/`.
- `arco-store`: the store, migrated with the shared files in `spec/store/` as `spec/store.md` says.
- `arco-os`: how processes start: no console window on Windows, the environment cleaned as
  `cleanInheritedEnv` cleans it, `capture` (a command's output with a time limit that ends its whole process
  tree), `which`, and signals on Unix. Every other crate starts processes through it. It is the one crate with
  `unsafe` code: on Windows, pointing DLL loading at Microsoft's ConPTY (`SetDllDirectoryW`).
- `arco-terminal`: a session's terminal. The mirror is alacritty_terminal's emulator, which matched xterm.js
  cell for cell on recorded agent output; a scan of the same bytes keeps what xterm.js reports (modes, cursor
  style, scroll region) and answers the agent's queries at the point it asked, held to
  `spec/vectors/replies.json`. Snapshots write the normal screen with its scrollback, the alternate screen when
  it is shown, and the modes, as `spec/terminal.md` says. Its `PtyProcess` runs one process in a terminal
  (portable-pty: ConPTY on Windows, with a `conpty.dll` beside the executable when there is one) with exactly
  the environment given, logs its output, and reports its end after its output.
- `arco-daemon` and its executable `arcod`: listens where the TypeScript daemon would and answers, so far, the
  daemon's own requests, `project.*` (finding the repositories in a project folder as `coordination/projects.ts`
  does), `account.list`, `colors.set`, and shell sessions: made, attached to (DATA channels, a snapshot first),
  typed into, sized by the client that claimed them, read, stopped, kept as detached when the daemon stops and
  restored from their logs when it starts. Its layout follows the TypeScript daemon's: `handlers/<area>.rs`, and
  modules named after the ones they port. `packages/cli/test/arcod.test.ts` runs the TypeScript CLI against it,
  and against the TypeScript daemon side by side; `bun scripts/parity.ts [--tests] [--strict]` says which
  requests it answers and which end-to-end test files pass with it (CI requires `terminal.test.ts`).

### Tests and scripts

`packages/core/test` checks core logic directly. `packages/cli/test` runs the CLI against a real daemon, with real
PTYs and git, and stand-in agents (`fakes/`). `harness.ts` gives each file its own isolated arco.
`packages/tui/test` checks the UI's helpers and that the embedded terminal works on the platform; `tui-drive.ts`
(`bun run drive-tui`) drives the real dashboard in a hidden terminal. `scripts/` builds
the executable (`build.ts`), checks it (`smoke.ts`), measures it (`bench.ts`), runs the tests (`test.ts`) and
packages it for npm (`npm.ts`).

## Where a change goes

- **A request to the daemon:** a handler in `daemon/handlers/<area>.ts`, its parameters typed (a new area's
  handlers are added to `handlers` in `daemon.ts`). `api.ts` picks it up, so `ArcoClient.request` knows its
  parameters and its result everywhere.
- **A command:** a function in `packages/cli/src/commands/<area>.ts`, listed in that module's `commands` (or
  `offline` when it needs no daemon) and under its area in `cli.ts`; its help in `help.ts`, and options that take a
  value in `VALUE_FLAGS`.
- **An agent:** its kind in `AgentKind` (`types.ts`) and an adapter in `agents/adapters.ts` (how it's started,
  resumed and heard from); a reader in `records/` when its records tell status or usage.
- **A home tab:** a module in `packages/tui/src/home/`, an entry in `HOME_TABS` (`tabs.tsx`), and its screen in
  `app.tsx`.
- **On the dashboard:** state in the part it belongs to (or a new part, put together in `dashboard/state.ts`), its
  key in `keys.ts`, and what it draws in the view module for that part of the screen.

## Invariants

Rules the code keeps everywhere. Change one only on purpose, and update this file.

- **Capabilities live in core.** The CLI and the dashboard ask the daemon; they don't spawn agents, run git on
  sessions, or write the store.
- **The daemon is the only owner of agents' PTYs.** No client kills an agent by leaving, and nothing but the daemon
  writes to an agent's terminal.
- **Terminal bytes never travel inside JSON.** They go in DATA frames on their own channel.
- **The CLI's output contract:** stdout holds only the result; `--json` prints exactly one JSON document; errors go
  to stderr with a stable `reason` and at most one exact next command; exit 0 done, 1 failed, 2 usage.
- **Agent hooks are silent and harmless.** `arco hook …` prints nothing to stdout, never exits non-zero, never
  starts the daemon, and gives up after a few seconds.
- **Unknown is reported as unknown.** Status, usage and limits say where they came from; missing data is `null`,
  never zero.
- **The user's checkout is never changed to look at it.** Diffs and conflict checks read through a temporary index
  (`git.snapshot()`).
- **Agents' own files are read, not rewritten.** When a conversation moves to another account, arco copies its
  record into that account's profile and edits only the copy. In an agent's configuration it adds and removes only
  its own entries (hooks, MCP servers, skill links).
- **Tests are isolated.** No test uses the real `~/.arco`, the default socket, or an agent's real home.

## Cross-cutting concerns

**The wire protocol.** Every frame is a big-endian u32 length, a type byte and a body: JSON (requests, responses,
events) or DATA (a channel and raw terminal bytes). A request names a method from `api.ts`; a response carries the
result or an error (`reason`, `message`, `next`). `spec/protocol.md` is its normative description, with golden
vectors in `spec/vectors/` and the environment in `spec/environment.md`. This contract is the boundary another
implementation of the daemon replaces: the daemon is moving to Rust behind it, with the CLI and dashboard unchanged.
`ARCO_DAEMON_COMMAND` makes clients start another daemon, so the end-to-end tests run against it.

**State.** Everything arco keeps is under `ARCO_HOME` (default `~/.arco`): the store (SQLite, migrated forward with
the shared migrations in `spec/store/`, backed up before a migration), each session's folder and output log, `config.toml`, and logs.

**Windows.** Every child process the daemon starts outside a PTY passes `windowsHide: true`, or the user gets a
console window per call. npm's `.cmd` shims are resolved (`resolveArgv`) and run without `cmd.exe`; prompts never
pass through it. A command run with a time limit ends its whole process tree (`capture.ts`).

**Performance.** Commands and hooks start from a bytecode-compiled executable and load only what they need. The
daemon reads records incrementally, a piece at a time, and pauses during long reads so it keeps answering.
`bun run bench` checks start times and memory against a saved baseline.

**Releases.** One executable per platform (`scripts/build.ts`), published as the npm package `arcocode`, which
installs the right platform package. `arco update` updates through whichever installer owns the copy.
