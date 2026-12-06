# AGENTS.md

Guidance for coding agents working on arco. Read ARCHITECTURE.md first; CONTRIBUTING.md has the rest.

## Commands

```sh
bun install
bun run typecheck                  # tsc, strict: sources and tests
bun run lint                       # Biome; bun run format fixes what it safely can
bun run test                       # all tests, in parallel (real daemon, PTYs, git)
bun run drive-tui                  # dashboard in a hidden PTY; prints screens to check UI changes
bun run bench                      # start times and memory against this machine's baseline
bun run build && bun run load      # the daemon under 1-30 stand-in agents: cpu, memory, lag, attach, hook latency
cargo test -p arco-hook -p arco-protocol   # arco-hook, the native program agents' hooks run (needs rustup)
bun run spec                       # regenerate spec/vectors and spec/methods.json after a protocol change
```

Tests isolate themselves (`isolatedEnv` in packages/cli/test/harness.ts sets `ARCO_HOME`, `ARCO_SOCKET` and every
agent's home). Never point a test at the real `~/.arco` or the default pipe/socket.

## Rules

- Capabilities live in `packages/core`; the CLI and TUI stay thin. New code goes where ARCHITECTURE.md's "Where a
  change goes" says.
- One job per module. A module that grows past about 500 lines splits by concern, the way `daemon/` and
  `dashboard/` are: `x.ts(x)` is the entry, its parts are in `x/`. In the TUI, the home tabs and the dashboard share
  code only through `ui/`.
- A daemon request is a handler in `packages/core/src/daemon/handlers/<area>.ts` with typed parameters; clients
  call it through `ArcoClient.request`, checked against `api.ts`.
- CLI contract: stdout holds only the result; `--json` prints exactly one document; errors go to stderr with a
  stable `reason` and at most one exact next command; exit 0 done, 1 failed, 2 usage. Read value options with
  `flagText`/`flagAgent`, never `flags.x` directly.
- Report unknown rather than guess: status and usage say where they came from, and missing data is `null`/unknown,
  never zero.
- Agent hooks (`arco hook …`) must stay silent on stdout, never exit non-zero, and never autostart the daemon.
- Windows: every non-PTY child process the daemon spawns must pass `windowsHide: true`, or users get a console
  window per call. Resolve npm `.cmd` shims with `resolveArgv`; never pass prompts through `cmd.exe`. Run a command
  with a time limit through `capture()`.
- Don't modify the user's index or worktree to inspect changes: use `git.snapshot()` (temp index).
- Terminal bytes travel as DATA frames, never inside JSON.
- The protocol is a contract (`spec/protocol.md`): change it by addition. A change to frames, the Windows pipe
  name or the set of methods is followed by `bun run spec` (regenerates `spec/vectors/` and `spec/methods.json`).
- A bug fix comes with a test that fails without it. Touching startup, hooks, record reading or daemon memory: run
  `bun run bench` before and after.
- When an invariant in ARCHITECTURE.md changes, update ARCHITECTURE.md in the same change. A user-visible change gets
  a line under `[Unreleased]` in CHANGELOG.md.
- The store's schema is the files in `spec/store/` (one per migration, never edited once released); both daemons
  apply them (`spec/store.md`).
- Rust (`crates/`): `arco-hook` (the native program agents' hooks run) and `arco-protocol`, which it uses, ship
  from `main` and are tested there; `arco-hook` must send exactly what `arco hook` sends
  (`packages/cli/test/hook-binary.test.ts`). The rest is a port of the daemon to Rust, paused on `main` and
  continued, slowly, on the `rust-port` branch: on `main`, leave it as it is; on `rust-port`, read `PORTING.md`
  first (where the port stands, its rules, what to do next) and keep it current.
- Comments in lowercase: sentences start small; names, acronyms and identifiers keep their capitals.
- Commit messages: what changed, as a sentence starting in lowercase (names, acronyms and identifiers keep their
  capitals).
- Don't open issues or pull requests unless you're asked to.
