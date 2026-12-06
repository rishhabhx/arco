# Porting the daemon to Rust

This file is the port's memory. Read it first whenever you work on the `rust-port` branch, and keep it current:
update **Status** and **Log** in the same commit as the work they describe. It says why the port exists, its
rules, where it stands, what to do next, how to stay in sync with `main`, and what to clear once it's finished.

## Why, and at what pace

The goals are product goals: a smaller download (the Bun-compiled `arco` is about 136 MB), a daemon that uses a
fraction of the memory, sandboxing agents with the operating system's own tools, and in the end one native binary.

Speed is not the reason. A load test on 2026-12-06 (`bun run build && bun run load`, an 8-core laptop) showed the
TypeScript daemon serving 20 agents with room to spare and about 30 before the machine itself was saturated; its
own limit was about 40 to 50 agents, at hook rates 10 to 20 times real use. So the port runs slowly, in the
background, while features keep shipping in TypeScript on `main`.

## Branches and keeping in sync

- `main`: the product, in TypeScript, plus two crates that ship from there: `arco-hook` (the native program
  agents' hooks run) and `arco-protocol`, which it uses. The rest of its `crates/` is the port as it was when it
  paused (end of phase 2), not changed or tested there.
- `rust-port`: the port. Every push runs `ci.yml` (the TypeScript suite) and `rust.yml` (the crates, then arcod
  behind the TypeScript CLI) on Linux, macOS and Windows.
- Bring `main` in at the start of every session, and at least weekly: `git checkout rust-port && git pull &&
  git merge origin/main`. Merge, never rebase: the branch is pushed and shared. Never push to `main` from here.
- The branch goes back to `main` once, when the port is finished (see **Finishing**), as a merge.

After every merge of `main`, go through this:

1. `bun install`, then `cargo build -p arcod`.
2. A new migration in `spec/store/`: add it to `MIGRATIONS` in `crates/arco-store/src/lib.rs` (and the version the
   store tests expect). Without it arcod refuses the store as `database_newer`.
3. `spec/methods.json` changed (`main` regenerates it with `bun run spec`): new requests go into **Status** as not
   ported; one arcod answers that was renamed or changed must be changed in arcod too.
4. `spec/vectors/` changed: `cargo test --workspace` says what no longer matches. The same covers `arco-hook` and
   `arco-protocol` when `main` changed them: a change made here to `arco-protocol` must keep `arco-hook` building
   and passing, since both go back to `main` together.
5. Before merging, `git log -p HEAD..origin/main -- <typescript files>` for the files listed in **Ported** below
   shows what changed in them: port each change to the module that ports that file.
6. `ARCO_TEST_ARCOD=1 bun test packages/cli/test/arcod.test.ts` and `bun scripts/parity.ts --tests`: a test file
   that passed before and fails now means `main` changed behaviour arcod had ported.

## Rules

- **Port, don't redesign.** The TypeScript code and the end-to-end suite are the specification. Keep names, error
  reasons, messages, field names and orderings; improvements wait until arcod passes the whole suite. Each Rust
  module's first doc line names the TypeScript file it ports.
- `ARCO_DAEMON_COMMAND` (JSON argv) makes any CLI test start arcod instead of the TypeScript daemon;
  `scripts/parity.ts` runs the suite that way.
- Every step comes with a test: a Rust test, or a test file that newly passes with arcod (then add it to the
  `--strict` list in `.github/workflows/rust.yml` and to **Status**). A bug fix comes with a test that fails without it.
- Review each port against its TypeScript source with a separate agent that is given only the two files and asked
  for behavioural differences (phase 1's review found seven; the five that mattered were fixed).
- No `unwrap`/`expect`/`panic` outside tests: nothing a client sends may panic the daemon. `unsafe` only in
  `arco-os`, each block with a `// SAFETY:` comment. Processes only through `arco-os` (terminals through
  `portable-pty` in `arco-terminal`). The environment is read once, in `crates/arco-daemon/src/config.rs`. Every
  dependency is named once in the root `Cargo.toml` and must pass `cargo deny check`.
- Comments in lowercase: sentences and bullets start small; names, acronyms and identifiers keep their capitals.
- Commit messages say what changed, as a sentence, with no attribution trailers.

## How to work a session

```sh
git checkout rust-port && git pull && git merge origin/main     # then the checklist above
export PATH="$USERPROFILE/.cargo/bin:$PATH"                     # Windows Git Bash, if cargo isn't found
cargo fmt --all
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
cargo build -p arcod
ARCO_TEST_ARCOD=1 bun test packages/cli/test/arcod.test.ts      # arcod behind the CLI, and beside the TS daemon
bun scripts/parity.ts                                           # the requests arcod answers, by area
bun scripts/parity.ts --tests [names]                           # which CLI test files pass with arcod
cargo deny check                                                # dependency policy (cargo install cargo-deny)
```

Pick the next item from **Next**, read the TypeScript it ports, port it with its tests, run the above, update
**Status** and **Log**, commit, push, and check both workflows on all three systems.

Things that bite: ConPTY asks the terminal where the cursor is (`ESC[6n`) before it runs anything, so a terminal
whose output doesn't go through a mirror that answers will hang. On Windows, sessions need Microsoft's ConPTY
(`bun install` fetches it into `vendor/conpty/`); without it arcod reports `windows-console` and colour queries
don't reach programs. Shell heredocs mangle backslashes: write files with an editor, not `cat <<EOF`.

## Layout

- `arco-protocol`: the frames, messages and Windows pipe name, tested against `spec/vectors/`. Shared with
  `arco-hook` on `main`.
- `arco-hook` (from `main`, not part of the port): the native program agents' hooks run; it sends what `arco hook`
  sends (`packages/cli/test/hook-binary.test.ts`). It stays when the port is finished.
- `arco-store`: the store, migrated with the shared files in `spec/store/` as `spec/store.md` says; sessions
  are saved whole on every change.
- `arco-os`: how processes start: no console window on Windows, the environment cleaned as `cleanInheritedEnv`
  cleans it, `capture` (a command's output with a time limit that ends its whole process tree), `which`, and
  signals on Unix. The one crate with `unsafe` code: on Windows, pointing DLL loading at Microsoft's ConPTY
  (`SetDllDirectoryW`).
- `arco-terminal`: a session's terminal. The mirror is alacritty_terminal's emulator; a scan of the same bytes
  (vte) keeps what xterm.js reports (modes, cursor style, scroll region) and answers the agent's queries at the
  point it asked, held to `spec/vectors/replies.json`. Snapshots write the normal screen with its scrollback, the
  alternate screen when it's shown, and the modes, as `spec/terminal.md` says. `PtyProcess` runs one process in a
  terminal (portable-pty) with exactly the environment given, logs its output, and reports its end after its
  output. `ColorQueries` and the colour parsing port `terminal/replies.ts`.
- `arco-daemon` and its executable `arcod`: listens where the TypeScript daemon would. `handlers/<area>.rs` as in
  `daemon/handlers/`; `sessions.rs` (runtimes, channels, restore, shutdown), `git.rs`, `projects.rs`,
  `coordination/projects.rs`, `accounts.rs`, `js.rs` (JavaScript's rules for reading parameters), `config.rs`,
  `server.rs` (requests answered side by side; PTY events on the daemon's thread). `arcod --methods` lists what
  it answers.

## Ported

TypeScript file → Rust module. Check these for changes after every merge of `main`.

| TypeScript (`packages/core/src/…`) | Rust |
|---|---|
| `protocol.ts`, `platform/paths.ts` (`pipeName`) | `arco-protocol` |
| `platform/store.ts` (schema, sessions, accounts, projects, events) | `arco-store` |
| `platform/capture.ts`, `platform/paths.ts` (`cleanInheritedEnv`) | `arco-os` |
| `terminal/pty.ts`, `terminal/replies.ts` (`ColorQueries`, colours), xterm.js's reports | `arco-terminal` |
| `daemon.ts` (hello, info, stop, subscribe, colors.set, views, sizing, channels) | `handlers/daemon.rs`, `sessions.rs` |
| `daemon/processes.ts` (shell sessions: create, launch, output, exit) | `sessions.rs`, `handlers/sessions.rs` |
| `daemon/restore.ts`, shutdown in `daemon.ts` | `sessions.rs` |
| `daemon/handlers/sessions.ts` (list, get, create, attach, detach, resize, claim, send, stop, screen) | `handlers/sessions.rs` |
| `daemon/handlers/projects.ts` (project.*), `daemon/projects.ts`, `coordination/projects.ts` | `handlers/projects.rs`, `projects.rs`, `coordination/projects.rs` |
| `daemon/handlers/accounts.ts` (account.list), `accounts/accounts.ts` (default accounts) | `handlers/accounts.rs`, `accounts.rs` |
| `git/git.ts` (worktreeRoot, mainRepoRoot, currentBranch) | `git.rs` |
| `agents/adapters.ts` (the shell adapter only) | `sessions.rs` |

## Status

As of 2026-12-06, the branch's start (`main` at 2fb4c6f).

| Phase | What | State |
|---|---|---|
| 0 | foundation: toolchain, `spec/`, `arco-protocol`, CI | done |
| 1 | a daemon without terminals: start, stop, restart, sessions, projects, accounts | done (gaps below) |
| 2 | terminals: mirror, ConPTY, attach, input, size, stop, restore, for shell sessions | done (gaps below) |
| 3 | agents: adapters, hooks, records and external sessions, accounts, gateways, limits, ACP | next |
| 4 | everything else: git (worktrees, diff, merge, stack, sync, turns, rewind), reviews, sub-agents, pipelines, schedules, PRs, notices, keep-awake, skills and plugins, cleanup | |
| 5 | the CLI in Rust | |
| 6 | sandboxing agents (Seatbelt, Landlock/seccomp, AppContainer/job objects), holder processes | |
| 7 | the dashboard: Bun TUI downloaded on demand, or a Rust TUI | |

Requests arcod answers: 21 of 105.

- daemon: `hello`, `daemon.info`, `daemon.stop`, `subscribe`, `colors.set` (not `hook`)
- sessions: `session.list`, `session.get`, `session.create` (shell), `session.attach`, `session.detach`,
  `session.resize`, `session.claim`, `session.send`, `session.stop`, `session.screen`
- projects: `project.list`, `project.add`, `project.rename`, `project.remove`, `project.open`
- accounts: `account.list` (who each is signed in as: unknown, with the reason)
- not yet: the rest of `spec/methods.json` (`bun scripts/parity.ts` counts them by area): accounts 9, changes 12,
  projects 6, sessions 15, skills 29, work 12, daemon 1.

CLI test files passing with arcod: 5 of 32, `agentupdates`, `hook-timeout`, `models`, `release`, `terminal` (CI
requires `terminal`). `projects` passes 3 of 4 (the fourth makes a worktree). `arcod.test.ts` (4 tests) runs the
CLI against arcod and the TypeScript daemon side by side.

Measured in phase 1 (Windows, idle): arcod 6 MB working set and 1.2 MB private, its release binary 2.4 MB; the
TypeScript daemon 54 MB and 233 MB. Not like for like yet.

## Decisions already made

So they aren't argued again without new evidence:

- **Emulator: alacritty_terminal.** On four recorded sessions (Claude Code, Codex) at 80 checkpoints it matched
  xterm.js on every cell (2,300 rows), cursor and alternate screen. vt100 merged bold with dim and lost attributes
  in its redraw. alacritty's processor holds back synchronized updates (DEC 2026), so the mirror applies them at
  once (`stop_sync`) as xterm.js does. alacritty keeps the inactive screen out of reach, so the mirror copies the
  normal screen just before the byte that enters the alternate one. alacritty knows only DECSET 1049, so 47 and
  1047 are fed to it as 1049, as xterm.js treats them.
- **Replies are xterm.js's,** worked out from a scan (vte) that stops at each query, not alacritty's own.
- **Snapshots** come from arco's serializer; they reproduce the screen exactly at 80 of 80 checkpoints (xterm's own
  serializer: 67 of 80).
- **Terminals: portable-pty.** It takes an exact environment and loads a `conpty.dll` found by name.
  alacritty's own tty was rejected: it inherits the daemon's environment and adds `WINDOWID`, `USER`, `HOME`.
  ConPTY keeps output open until the terminal closes, so after the process ends the terminal closes once output
  has been quiet 200 ms (at most 1.5 s, as the TypeScript daemon waits). Typing goes through a writer thread.
- **Microsoft's ConPTY** is found where the TypeScript daemon finds it (beside the executable, the repository's
  `vendor/conpty/<version>/<arch>`, `<ARCO_HOME>/conpty/<version>/<arch>`) and made the DLL folder.
- **Parameters** are read with JavaScript's rules (`js.rs`) so a request gets the same answer from either daemon;
  project repositories sort as `localeCompare` (exact for ASCII).
- **Requests** on one connection are answered side by side; what must follow an answer (a snapshot after
  `session.attach`) runs after it's sent.

## Known gaps in the phases marked done

- `session.create` runs shells only: other agents, and `worktree: true`, answer `not_supported`.
- Windows' own console (no `conpty.dll`): the TypeScript daemon then leaves queries to clients and filters their
  replies (`ReplyFilter`, `replyGate`); arcod always answers and filters nothing.
- Not ported around sessions: notices, keep-awake, the queue drain, pipelines on exit, a session restarting in
  place (`rt.restart`), the setup and warm phases, automatic naming, turn checkpoints, `session.events`; the last
  activity time is saved only with other changes.
- `daemon.info` reports keep-awake as off; `hook` isn't answered.

## Next

Phase 3, in this order (TypeScript sizes in lines):

1. The `hook` request: `daemon/hooks.ts` (528): status from Claude Code's, agy's and grok's hooks; Codex's
   (`agents/codexhooks.ts`).
2. Agents in sessions: `agents/adapters.ts` (467) for claude, codex, opencode, antigravity, grok, fx; resolving
   npm shims (`resolveArgv`); the files agents are given (`agents/agentconfig.ts`, `agents/mcp.ts`); account
   environments (`accounts/accounts.ts`, `accounts/gateways.ts`); the screen probes and status by source in
   `daemon/processes.ts`. Then `e2e`, `hooks`, `more-agents`, `codex-hooks` should pass.
3. Records: `records/*.ts` (watch, lines, observed, claude, codex, opencode, antigravity) and `daemon/watching.ts`:
   status from records, external sessions, `session.adopt`. Then `watch`, `opencode`, `continue`.
4. Accounts: add, remove, default, login, logout, setKey; who each is signed in as (`accounts/status.ts`, through
   `capture`); usage (`accounts/usage.ts`); limits (`accounts/limits.ts`, `daemon/limits.ts`). Then `accounts`,
   `gateways`, `notices`.
5. ACP (`agents/acp.ts` and the bridge). Then `acp`.

Phase 3 ends when those files pass with arcod on all three systems. Phase 4's largest parts are `git/` (merge 375,
git 307), `daemon/review.ts` (510), `coordination/pipeline.ts` (478) and `subagents.ts` (425), and `skills/`
(about 3,000 lines).

## Finishing

The port is finished when every file in `packages/cli/test` passes with arcod as the daemon on Linux, macOS and
Windows (`--strict` over the whole list), and `bun run load`, pointed at arcod, shows it at least as good as the
TypeScript daemon. Then, in order:

1. Ship arcod: the npm packages carry it with `conpty.dll` and `OpenConsole.exe` beside it (`scripts/npm.ts`,
   `release.yml`), and `arco` starts it by default (`daemonCommand` in `platform/paths.ts`), the TypeScript daemon
   still selectable for one release.
2. After that release: remove the TypeScript daemon (`daemon.ts`, `daemon/`, `terminal/` with the xterm.js
   dependencies, and whatever in `records/`, `accounts/`, `git/`, `coordination/` and `skills/` only it used),
   and `scripts/fetch-conpty.ts` once packaging fetches ConPTY.
3. Clear what only the port needed:
   - this file, and the lines pointing to it in `AGENTS.md`, `CONTRIBUTING.md` and `ARCHITECTURE.md` (whose crates
     section takes **Layout** from here);
   - `scripts/parity.ts`; the side-by-side parts of `packages/cli/test/arcod.test.ts` and its `ARCO_TEST_ARCOD`
     gate;
   - `.github/workflows/rust.yml`, folded into `ci.yml` for `main`, its `--strict` step over the whole suite;
   - the first doc line of each Rust module that points at the TypeScript file it ported;
   - `js.rs`, once no client relies on JavaScript's reading of parameters;
   - `CONPTY_VERSION`, kept in both `crates/arco-daemon/src/config.rs` and `terminal/conpty.ts`: one place;
   - `spec/` generation: `scripts/spec-vectors.ts` makes the vectors from the TypeScript code; without it they
     become fixtures, and `packages/core/test/spec.test.ts` checks the client only;
   - `AGENTS.md`'s Rust line, which sends people here: it becomes the daemon's rules for Rust;
   - decide whether `ARCO_DAEMON_COMMAND` stays (handy for testing another daemon build). `ARCO_HOOK` and
     `arco-hook` stay: they're part of the product, not the port.
4. Phase 5 (the CLI in Rust) gets its own finishing list when it starts.

## Log

- 2026-12-06. Phase 0: `spec/` (protocol, environment, store, vectors, methods), `ARCO_DAEMON_COMMAND`, the
  workspace and its rules, `arco-protocol`, CI. Phase 1: the shared migrations, `arco-store`, `arco-daemon` and
  `arcod`, `project.*`, `account.list`, `js.rs`, `scripts/parity.ts`, a review against the TypeScript (seven
  differences; the five that mattered fixed). Phase 2: the emulator comparison, `arco-os`, `spec/terminal.md` with xterm.js's replies,
  `arco-terminal`, shell sessions in arcod; `terminal.test.ts` passes with arcod and CI requires it. A load test of
  the TypeScript daemon then showed it holds up, so the port was paused on `main` and moved to this branch.
- 2026-12-06, later. `main` shipped `arco-hook` (built with `arco-protocol`, packed and released beside `arco`);
  merged here. Nothing in the port changed.
