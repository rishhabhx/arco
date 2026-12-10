# Contributing to arco

Thanks for helping. arco is looked after by a team of maintainers who are active every day: pull requests get read
quickly, and high-value ones are very much appreciated: a fix for a real bug, support for an agent's new release, a
measured speedup, or a feature agreed in an issue. A small, focused change with a test lands fastest.

## What gets merged, and what doesn't

Welcome without asking first:

- Bug fixes, with a test that fails without the fix.
- Support for an agent's new release when it breaks something (a changed record format, hook payload, or flag).
- Clearer errors, faster paths you've measured (`bun run bench`), and documentation fixes.

Open an issue before starting:

- A new feature or command, a new agent, or a new setting. Say what problem it solves; we'll agree on the shape
  before you write it.
- Anything that changes the daemon's requests (`packages/core/src/api.ts`), the record formats arco reads, or
  what's stored in `~/.arco`.

Usually not merged:

- Large refactors or reformatting mixed into a fix. Send them separately, or not at all.
- Changes without tests where a test is possible.
- New dependencies where a few lines would do.
- Code the author can't explain (see [AI-assisted contributions](#ai-assisted-contributions)).

## Setup

You need [Bun](https://bun.com) (the version in `package.json`), git, and Node 22 (some stand-in agents in the tests
run on it). With Rust ([rustup](https://rustup.rs), which installs the toolchain `rust-toolchain.toml` names;
on Windows also the Visual Studio Build Tools), `bun run build` also builds `arco-hook`, the small program agents'
hooks run; without it, hooks run `arco hook` instead.

```sh
bun install
bun run typecheck    # tsc, strict, sources and tests
bun run lint         # Biome: formatting and lint rules
bun run test         # every test, in parallel
```

`bun run format` fixes formatting and the lint findings that are safe to fix. `bun run arco` runs arco from source.

The Rust port of the daemon (`crates/`) is paused on `main` and continues on the `rust-port` branch; `PORTING.md`
there says how to build it, where it stands and what comes next.

## Where things are

- `packages/core`: everything arco can do. The daemon that owns every agent's terminal, the agents, accounts,
  records, skills, git work and the request contract. Its tests are in `packages/core/test`.
- `packages/cli`: the `arco` command. It parses arguments and asks the daemon; one module per area in
  `src/commands/`. The end-to-end tests are in `packages/cli/test`.
- `packages/tui`: the terminal UI (OpenTUI and Solid): the home tabs in `src/home/`, a project's dashboard in
  `src/dashboard/`, and the building blocks both use in `src/ui/`. Its tests are in `packages/tui/test`.
- `crates`: `arco-hook`, the native program agents' hooks run, and `arco-protocol`, the wire format it speaks.
  The other crates are a Rust port of the daemon, paused here; it continues on the `rust-port` branch
  (`PORTING.md` there).
- `spec`: the wire protocol between the daemon and its clients, its golden vectors, and the environment arco
  reads.
- `scripts`: build, smoke test, benchmark, test runner, npm packaging, the spec's vectors.

[ARCHITECTURE.md](ARCHITECTURE.md) is the map: how the parts fit, and the rules they keep.

## Running and debugging

- Your own arco is safe while you work: point a development arco elsewhere with `ARCO_HOME` (its state) and
  `ARCO_SOCKET` (its daemon's socket). The tests always do.
- `bun run drive-tui` runs the dashboard in a hidden terminal against a throwaway daemon and prints each screen.
  Use it to check a UI change.
- The daemon logs to `<ARCO_HOME>/logs/daemon.log`. `arco doctor` checks the setup; `arco daemon restart` picks up
  your changes, and its agents continue.
- `bun run build && bun run smoke` builds the single executable and checks it on its own.

## Tests

- Core logic gets a test in `packages/core/test`. Anything a user does goes through the CLI against a real daemon,
  in `packages/cli/test`; `harness.ts` gives each test file its own arco and stand-in agents (`fakes/`).
- A test never touches the real `~/.arco`, the default socket, or an agent's real home: use `isolatedEnv`.
- A bug fix comes with a test that fails before the fix.
- If you touch startup, hooks, the record readers or the daemon's memory, run `bun run bench` before and after
  (`--save` stores this machine's baseline). Nothing should get more than 15% worse.
- The live checks run real agents with your own logins, on cheap models, and spend a few tokens; they're not part of
  `bun run test`. Run them when you change how arco starts, reads or watches a real agent:
  `bun packages/cli/test/live-agents.ts [claude] [codex] [opencode]` (a full turn, stop, resume and a follow-up
  for each agent arco starts) and `bun packages/cli/test/live-external.ts` (a Claude Code started outside arco,
  shown with Claude's own status). Pick models with `LIVE_CLAUDE_MODEL`, `LIVE_CODEX_MODEL` and
  `LIVE_OPENCODE_MODEL`. A free OpenCode model can hit its daily limit in OpenCode's own screen; the check then says
  "blocked (usage limit)" rather than failing.

## Pull requests

- One change per pull request, with a short description in your own words: what changed, why, and how you checked
  it.
- `bun run typecheck`, `bun run lint` and `bun run test` pass. CI runs them on Linux, macOS and Windows; say if
  you could only test one OS.
- Commit messages say what changed, as a sentence starting in lowercase: "arco attach follows its session through a
  daemon restart". Names, acronyms and identifiers keep their capitals.
- Comments are in lowercase: a sentence starts small ("// the daemon answers once it's listening"). Names and
  acronyms keep their capitals (Claude Code, Windows, PTY, JSON), and so do identifiers.
- Windows matters: every child process the daemon starts must not open a console window (see ARCHITECTURE.md).

## AI-assisted contributions

Using AI tools is fine. What matters is that you understand the change and stand behind it.

- Say in the pull request if AI wrote a large part of it, and which tool.
- You must be able to explain every line and answer review questions yourself.
- Write the pull request description and replies yourself.
- Agents working in this repository follow `AGENTS.md`. They don't open issues or pull requests on their own.

## Releases and the changelog

The maintainers release from a `vX.Y.Z` tag, often; the release workflow builds every platform and publishes to npm.
Add a line under `## [Unreleased]` in [CHANGELOG.md](CHANGELOG.md) for anything a user would notice.

Each release also gets the other package managers' files, from its archives' checksums (`scripts/packages.ts`): a
Homebrew formula and a Scoop manifest (attached to the release, and pushed to `rishhabhx/homebrew-tap` and
`rishhabhx/scoop-bucket` when the repository has a `PACKAGES_TOKEN` secret that can push to them), WinGet manifests
and the AUR's `arcocode-bin` (in `arcocode-packages-<version>.zip` on the release). WinGet: a pull request adding
`winget/manifests/…` to microsoft/winget-pkgs (`winget validate --manifest <folder>` checks it first). AUR: the
`aur/arcocode-bin` folder pushed to `ssh://aur@aur.archlinux.org/arcocode-bin.git`. An install through any of them is
left to its package manager by `arco update`, which says that package manager's command.

## Security

Please don't report a vulnerability in a public issue: see [SECURITY.md](SECURITY.md).
