# Architecture

This is a map of arco for people changing it: what the parts are, where they live, and the rules they keep. It
names modules rather than linking to them; search for the names.

## Bird's-eye view

arco runs coding agents (Claude Code, Codex, OpenCode, Antigravity, Grok Build, any ACP agent, or a plain shell)
side by side, usually each in its own git worktree, and orchestrates them: a dashboard to watch them, and an agent
of their own (the arco agent) to run them.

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
an editor) and read usage and limits from them. A conversation arco is done with keeps its records, so arco remembers
it in `~/.arco/forgotten.json` (`daemon/forgotten.ts`) and doesn't list it as an outside agent until it goes on:
a removed session's, one a session left for another (`/clear`, a chat moved to another agent), and an outside agent
taken off the list.

## Entry points

- `packages/cli/src/main.ts`: the executable's entry. `arco hook …` (run by agents on every prompt and turn) goes to
  `hook.ts`, which loads only the daemon client; everything else goes to `cli.ts`. Agents' hooks run
  `crates/arco-hook` instead when it sits beside the executable (`hookCommand` in `platform/paths.ts`): it does
  what `hook.ts` does, starting in a few milliseconds where arco takes tens.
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
    hooks report. `daemon/restore.ts` brings sessions back after a restart. `daemon/chat.ts` runs a chat session
    (`meta.transport` "chat"): no PTY, its agent behind arco's own chat (below), one turn at a time, the conversation
    kept by arco so it moves between agents, accounts and models. The other modules there are named for what they do
    (limits, continue, watching, notices, prs, schedules, queue, review, handoff, subagents, orchestrator, probes,
    conflicts, cleanup).
- `api.ts`: the request contract, as a type. Each method's parameters and result are read from its handler, and
  `ArcoClient.request` is checked against it.
- `protocol.ts` (the framing), `client.ts` (`ArcoClient`), `types.ts` (sessions, accounts, projects).
- `agents/`: how each agent is started and heard from. `adapters.ts` has one adapter per agent (its command line,
  hooks, how to resume); `acp.ts` speaks the Agent Client Protocol (and serves as the JSON-RPC client for Codex's
  app-server); `claude-stream.ts` speaks Claude Code's stream-json; `mcp.ts` serves arco's own tools over MCP: the sub-agent
  tools every agent gets (`mcp/subagents.ts`, with `move_conversation`, which moves the agent's own conversation
  once its turn ends: `daemon/handoff.ts` `moveSession`), and the arco agent's, for running arco (`mcp/agent.ts`).
  Every set but a chat's alone has the pull request tools (`mcp/prs.ts`, `daemon/prtools.ts`): status, failed
  checks' logs, rerun, update and merge, the merge only at the head the agent last read (`meta.prSeenHead`, and
  `gh pr merge --match-head-commit`).
  `arco mcp --outside` serves the arco agent's tools to agents arco didn't start, from an `arcocode` entry that
  `outside.ts` puts in each agent's own user-level config (a separate name, so it never shadows the per-session
  `arco` server; inside an arco session it lists no tools).
- `accounts/`: several logins per agent (profiles), gateway accounts, plan limits, usage, models. `status.ts` asks
  who each is signed in as; `probe.ts` asks Claude Code and Codex about an account without a prompt (email, plan,
  limit windows, models; `daemon/probes.ts` keeps the answers, asked again when a screen wants them five minutes
  on); `carry.ts` moves a conversation to another account.
- `records/`: agents' own records, read incrementally. `watch.ts` turns them into live sessions (one module per
  agent: `claude.ts`, `codex.ts`, `antigravity.ts`, `opencode.ts`); `activity.ts` counts them for the Activity tab;
  `lines.ts` reads a file a piece at a time.
- `chat/`: what a chat is (`types.ts`: its items) and how it's kept (`log.ts`: `~/.arco/chats/<id>.jsonl`), the
  agents behind it, each in its own structured protocol (`driver.ts`; `claude.ts` over stream-json, its permissions
  asked of arco; `codex.ts` over Codex's app-server, its approvals asked of arco; `acp.ts` for the rest), and what an
  agent is given of a chat it didn't see all of (`context.ts`). Each agent and account keeps its own conversation in a
  chat (`meta.chatThreads`: its id and how many of the chat's items it has seen; items its turns made carry `by`):
  coming back, it goes on in it and is given only what it missed; one new to the chat, or whose conversation can't
  be opened, is given the conversation so far. What's left out to save room is said by number, and the agent reads it
  with `read_conversation` (`chat.read`; every chat's agent has it, `agents/mcp/chat.ts`). The arco agent is a chat:
  arco's own, and one per project (`daemon/orchestrator.ts`, its project in `meta.project`). A message written while
  a turn runs waits in the engine's queue (its item `queued`); it can be taken back (`withdrawn`), or sent now, which
  ends the turn, as a steer does. An edit from an earlier message marks it and what follows `rewound`, clears
  `meta.chatThreads`, and the next conversation is given the chat before it; a fork is a new chat with the items up to
  a reply (`meta.forkedFrom`). Nothing is deleted from the log, and `context.ts` leaves set-aside items out. Items an
  agent's process names are prefixed with that driver's run, since some agents count their ids from 1 in each
  process. `@` and `#` in a message (`chat/mentions.ts`, `daemon/mentions.ts`) are offered while writing
  (`chat.mentions`) and explained to the agent with the message.
- `git/`: worktrees, diffs, merges, and the env files a new worktree gets (`env.ts`: every untracked `.env*` in the
  main checkout, nested ones too). `coordination/`: reviews, handoffs (with `conversation.ts`, which reads each
  agent's record into the conversation the next agent gets), sub-agents, the arco agent (`orchestrator.ts`: the chat
  that runs arco for the user), pipelines, schedules, pull requests, projects, and tasks across several repositories
  (`workspace.ts`: in a folder that isn't a repository, `.arco/tasks/<name>` with a worktree of each repository the
  task needs, on one branch). A session's repositories are its parts (`repoParts`: its one, or each of such a
  task's); `daemon/parts.ts` reads and acts on its changes part by part (diffs with each repository's folder before
  the paths, checkpoints in each at once, merges all-or-none, a pull request per repository that changed, stacks
  that take a session into every repository or none). A review of such a task works in a folder like it, a detached
  worktree of each at its snapshot; its pull requests are watched one per repository (`meta.prs`, by folder). `skills/`: skills and plugins. `terminal/`: PTYs, Windows' ConPTY, answers to terminal
  queries. `platform/`: paths, config, the store, notifications, releases and updates (`update-check.ts`: whether a
  newer arco is out, asked of the registry at most every six hours), and arco's font (`font.ts`, with `zip.ts` to
  unpack its download). Both downloads go through `download.ts`: into arco's home as they arrive, the rest asked
  for (an HTTP range) when a connection drops or stalls, and what came kept for the next try; the caller checks
  the checksum. `keybindings.ts` names the screens' keys and reads `~/.arco/keybindings.json`: a screen passes each
  key through `remap`, which turns a moved key into the default its code knows and drops a default moved away, so
  the dashboard's and the chat's handlers keep reading the defaults.

- `remote/`: remote access. `server.ts` is the daemon's listener for paired devices (`arco serve`: HTTP for
  `/health` and `/pair`, a WebSocket per connection carrying the same frames as the local socket); `devices.ts`
  keeps the host's id, its devices and one-time pairings in the store; `keys.ts` is the P-256 signing a device
  signs in with (WebCrypto, so it runs in a browser too); `scopes.ts` says what each request needs from a device
  (`read`, `operate`, `terminal`, `admin`, or `local`: never remote). `identity.ts` and `connect.ts` are the other
  side: this machine as a device of other hosts (its key, `~/.arco/hosts.json`, `arco --host`). A remote
  connection's `Conn.principal` is pending until it answers the host's challenge (`daemon/handlers/remote.ts`
  `auth`), then the device's. `daemon/flow.ts` keeps a connection that can't keep up from holding more than about a
  megabyte: its terminals skip output and repaint once it catches up, its sessions' updates wait. `webapp.ts`
  serves the web app's build (embedded in the executable, or `apps/web/dist/arco-web` from source). `push.ts` is
  web push: a paired browser subscribes with the host's VAPID key (made once, in the store) and `daemon/notices.ts`
  sends it the same notices as the desktop, ntfy and the webhook, encrypted for that browser alone; a revoked
  device's subscriptions get nothing, and one its push service calls gone is dropped. `relay.ts` is the host's side
  of a relay (`arco serve --relay`, `services/relay`): a control connection in the room named by the host's
  identity key (`devices.ts` `identity()`, which devices learn when they pair), and a connection per device that
  comes through it. `e2e.ts` makes those end to end: the device signs in by the handshake itself, so its `Conn`
  starts as the device's, and the relay forwards sealed bytes it can't read (`relay-wire.ts` is what both agree on).
  A device can pair through it too: it signs the handshake with the key it pairs, checks the host's key against the
  thumbprint in the pairing link, and sends the secret sealed (`server.ts` `redeemPairing` answers both ways).

### packages/client and apps/web

`packages/client` is what an app that isn't the terminal uses to reach hosts (browsers now, React Native later):
no UI framework and no Node, only WebSocket, fetch and WebCrypto. `pairing.ts` redeems a pairing link (checking
`/health` first), `connection.ts` is one host's connection (signs in, the one retry loop with backoff, `wake()`
probes before replacing, a request is never replayed, attachments and `onLive` hooks follow a new connection),
`stores.ts` keeps a host's sessions and a chat's items, `catalog.ts` holds every paired host, and a platform gives
its own `ClientStorage` for the key and hosts. `apps/web` is the React app on top (Vite, Tailwind, Base UI,
xterm.js), its key non-extractable in IndexedDB; `scripts/build.ts` builds it and embeds `dist/arco-web`. It asks
hosts only through `ArcoClient`'s methods, checked against `api.ts`, and keeps nothing of a host's but what this
device chose (drafts, panel widths, the theme). Its service worker caches nothing; it only shows web push, with one
registration per host (a subscription belongs to one host's key).

### packages/cli

`main.ts` and `cli.ts` as above; `commands/<area>.ts` (sessions, changes, review, subagents, projects, accounts,
skills, system); `attach.ts` (a terminal attached to a session); `acp-bridge.ts` (the terminal of an ACP session).

### packages/tui

`app.tsx` holds the screens (`Root`): the start screen (`splash.tsx`), the home tabs, a project's dashboard, and
the arco code screen Esc opens on the home tabs (`ambient.tsx`). It also restarts the daemon on a newer arco once no
agent is mid-turn, and quits asking the CLI to run the dashboard again after an update (`cli.ts` waits on the new one).

- `offers/`: the screens arco puts over the home tabs, on its own once per start or when asked: arco's font beside
  the terminal's (`font.tsx`) and a newer arco (`update.tsx`, which also looks for one in the background). Their state,
  and the key hold that keeps the tabs under them from reacting, are in `ui/offers.ts`.

- `home/`: the home tabs, one module each (`projects.tsx`, `accounts.tsx`, `skills.tsx`, `activity.tsx`,
  `settings.tsx`, `agent.tsx`), and the tab bar they share (`tabs.tsx`). The Activity tab's views are in
  `home/activity/`, the Settings tab's cards with parts of their own (usage limit, display, updates) in
  `home/settings/`.
- `dashboard.tsx` and `dashboard/`: a project's dashboard. Its state is made of parts (`screen`, `sessions`,
  `layout`, `changes`, `terminal`, `form`) that `dashboard/state.ts` puts together; `keys.ts` says what each key
  does; `view.tsx` draws it from `header`, `sidebar`, `session` (with `diff` and `details`) and `newsession`, with
  the dialogs over it (`switcher`, `prefs`).
- `ui/`: what every screen uses: colours and status looks (`theme.ts`), icons, cards, meters and charts, the
  picker, the wordmark and the shuffling pixel field behind it (`art.ts`, `field.ts`), what an embedded terminal
  needs (`terminal.ts`), the mouse (`mouse.ts`: a click selects or opens, the wheel scrolls, a drag copies), the
  clipboard (`clipboard.ts`), what's remembered of how screens were left (`uistate.ts`), and a chat (`chat/`:
  `view.tsx` draws one, for the Agent tab and a chat session in a dashboard, with find and the message cursor;
  `items.tsx` its rows, a reply drawn block by block so only the one being written changes; `composer.tsx` the box,
  with earlier messages, what's put aside (`stash.ts`), mentions and edits; `logic.ts` what's worked out apart from
  drawing; `state.ts` follows its items, putting a stream's pieces in once a frame; `picker.tsx` chooses what it runs
  on).

A screen with parts follows the daemon's pattern: `x.tsx` is its entry and `x/` holds its parts, each given the
screen's state and doing one thing. The home tabs and the dashboard share code only through `ui/`.

### services/relay

The relay hosts reach devices through when the devices can't reach them (`arco serve --relay`). A host keeps a
connection in the room named by its identity key's thumbprint, proving it holds that key; each device that comes
for it gets a stream the host joins, and the relay forwards their messages as they are. They're end to end
encrypted (`core/src/remote/e2e.ts`), so the relay sees who connects and how much, never what. Nothing is stored.
`room.ts` is one room and `endpoint.ts` what each connection does to it; `bun.ts` runs them in one process (tests,
self-hosting), `worker.ts` on Cloudflare, a Durable Object per room (`wrangler.toml`).

### crates

`arco-hook`, the native program agents' hooks run, and `arco-protocol`, the wire format it speaks, ship from here.
The other crates are a Rust port of the daemon (a Cargo workspace, the root `Cargo.toml`), held to `spec/` and to
the same end-to-end tests. It is paused on `main` at its third phase of eight (the daemon's own requests, projects, accounts, and
shell sessions in their terminals) and continues on the `rust-port` branch, where `PORTING.md` has its layout,
status and plan. The daemon arco runs is the TypeScript one in `packages/core`.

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
- **Agent hooks are silent and harmless.** `arco hook …` and `arco-hook` print nothing to stdout, never exit
  non-zero, never start the daemon, and give up after a few seconds.
- **Unknown is reported as unknown.** Status, usage and limits say where they came from; missing data is `null`,
  never zero.
- **The user's checkout is never changed to look at it.** Diffs and conflict checks read through a temporary index
  (`git.snapshot()`).
- **Agents' own files are read, not rewritten.** When a conversation moves to another account, arco copies its
  record into that account's profile and edits only the copy. In an agent's configuration it adds and removes only
  its own entries (hooks, MCP servers, skill links).
- **Every request says what a remote device needs to make it** (`remote/scopes.ts`, checked against
  `spec/methods.json`). The local socket is the OS user and may do everything; a device may do what its scopes
  allow, and nothing before it has signed in. No reusable secret (a token, a password) is ever sent: a device signs
  each connection's challenge with its key. A route through something in between (the relay) is end to end
  encrypted, and the device checks it reached the host's identity key before it says anything.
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
