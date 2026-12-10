# Changelog

What changed in each release of arco, newest first. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- Remote access, the first part: other machines (and soon phones and browsers) can run arco's sessions on this one.
  - `arco pair` makes a one-time link (5 minutes). On another machine, `arco hosts add '<link>'` pairs it, and
    `arco --host <name>` then runs any command, or the dashboard, on this machine.
  - Each device signs in with its own key and never sends a password or token. What it may do is chosen when it's
    paired: `--scope operate` (the default) runs, answers and merges agents but can't type into terminals; `full`
    can do everything; `read` only watches.
  - `arco devices` lists them, and `arco devices rm` cuts one off at once. `arco serve on|off` says whether this
    machine listens at all.
  - It listens on this machine only (`[remote]` in config.toml). `arco serve on --tailscale` gives it an HTTPS
    address on your tailnet (it sets up `tailscale serve`, and `arco serve off` takes it down); `--url` names a
    tunnel or domain of your own. Pairing links use that address first.
  - A device on a slow connection never slows the others: its terminals catch up with a fresh screen.
  - A web app comes with arco and is served at the listener's address: open a pairing link in a browser (phone or
    computer) and it pairs, then lists every paired host's sessions live, the ones waiting on you first. A chat
    session shows its conversation, takes messages and answers permission prompts; any other session shows its
    terminal, which a `full` device can type into and an `operate` one can send a line to or answer the prompt it
    waits on. The browser's key can't be read out, not even by the app. It can be installed as an app.
  - The web app is a full workspace: a sidebar of every host's projects and threads, a chat that folds an agent's
    work into one line and renders markdown with highlighted code, a composer with drafts, history, mentions, a
    queue, steering and a model, account and effort picker, a changes panel per session or turn, a shell beside any
    thread, a details panel (pull request checks, re-run, update and merge; local merge, sync and review; sub-agents
    and activity), find in a thread, a command palette (ctrl+K), light and dark themes, and notifications when a
    thread needs you. Pages for pull requests, pipeline runs and this week's activity, and settings per host:
    accounts, usage and plan limits, projects with their scripts and schedules, devices (pairing with a QR code),
    skills and plugins, integrations, and arco doctor's checks.
  - In the web app: select several threads in the sidebar (ctrl or cmd+click, shift+click) to mark done, snooze,
    stop or remove them together; comment on lines in the changes panel and add the comments to your message for
    the agent; and an issues page lists a project's GitHub issues (through `gh`) and starts a thread on one.
  - `arco pair` shows its link as a QR code too, for a phone to scan.
  - Web push: in the web app's settings, a host's notices (a thread needs you, failed, finished) reach that browser
    even while arco isn't open, encrypted for it alone. `arco settings notify --test` reaches them too.
  - `arco serve --relay <address>` makes this machine reachable through a relay, with no port to open: it keeps a
    connection to the relay, and devices come to it through there, end to end encrypted with the host's key (which
    each device learns when it pairs), so the relay can't read or alter what they say. `services/relay` is a relay
    you can run yourself (`bun services/relay/src/bun.ts`, or on your own Cloudflare account: `bunx wrangler deploy` in
    `services/relay`); `--no-relay` leaves it. The web app learns a host's
    relay when it pairs or signs in, and goes through it when the host's own address doesn't answer. Pairing links
    name the relay and the host's key too, so a device that can't reach the host pairs through the relay; the
    secret goes only to the key the link names. A relay can serve the web app too (`--web <dir>`, or the Worker's
    assets), and then pairing links open on it: a phone anywhere scans the code and pairs.
    `arco hosts add` pairs through the relay too, and `arco --host` goes through it when the host's address doesn't
    answer.
    A host pings its relay and connects again when the relay stops answering, so a connection that died without
    notice (a router, a sleeping laptop) doesn't leave it unreachable. On Cloudflare, a host's room sleeps while
    nothing is said, so an idle host costs nothing (`services/relay/README.md` has the setup).
- Each release comes with a Homebrew formula, a Scoop manifest, WinGet manifests and an AUR package
  (`arcocode-bin`), made from its archives and their checksums, so arco can be installed through those package
  managers once they're published.
- Your own keys: `~/.arco/keybindings.json` moves any of the dashboard's and the chat's keys by name, e.g.
  `{ "session.merge": "M", "chat.find": "ctrl+g", "dashboard.findSession": ["ctrl+k", "ctrl+p"] }` (null takes a key
  away). `arco keys` lists every name with its keys and what it does, and says what's wrong in the file; the
  dashboard says so too when it opens. A key that can't be used leaves its name as it was.
- arco's chat (the arco agent's, and any chat session) does more with what you write:
  - A message written while the agent works waits for its turn to end, shown as queued: ctrl+e writes the last one
    again, and picking one (ctrl+↑) sends it now or takes it back. alt+⏎ steers instead: the turn ends and your
    message goes in at once. `[chat] followUp = "steer"` in config.toml swaps the two.
  - ↑ brings back your earlier messages, and ctrl+s puts what you're writing aside for later (ctrl+s with nothing
    written brings it back). What you were writing stays with its chat when you look elsewhere.
  - `@` offers the folder's files and arco's sessions, `#` the repository's open pull requests; the agent is told
    what each one is (the file's path, the session's state and folder, the pull request's title and branch).
  - Pick a message (ctrl+↑): edit one of yours, and the chat goes on from there with what came after set aside;
    fork a new chat from a reply; copy any of them.
  - Tool calls in a row fold into one line (⏎ or a click opens them), ctrl+t hides tool calls and thinking
    altogether, and ctrl+f finds what the chat said.
  - Replies being written draw smoothly: only the part still being written is drawn again.
- Agents act on their pull request themselves, with new tools every agent arco starts has: `pr_status` (open,
  mergeable, review, auto-merge and each check that hasn't passed), `ci_logs` (the end of each failed GitHub Actions
  job's failed steps), `ci_rerun` (run the failed jobs again), `pr_update_branch` (bring the base in, by merge or
  rebase) and `pr_merge`. A merge takes only the head the agent last looked at: if anything was pushed since, it's
  refused and nothing is merged, and Claude Code asks you before every merge. The arco agent has them for any session,
  and from the command line they're `arco pr status|logs|rerun|update|merge <id>`.
- arco for agents it didn't start: `arco mcp install` adds an `arcocode` MCP server to the user-level config of
  Claude Code and Codex (each account's), OpenCode, agy and grok. A Claude Code or Codex you open anywhere then has
  the arco agent's tools (overview, start_session, wait_for_sessions, review_session, merge_session…), so it can run
  arco's sessions for you; the sessions it starts are yours, in the dashboard as any other. `arco mcp status` and
  `arco mcp uninstall` show and take out only that entry. Inside an arco session the server lists no tools, as the
  session has arco's own.
- A chat's agent reads the chat itself with a new tool, `read_conversation`: messages by number, or the ones that
  mention something. When a chat comes to an agent that wasn't given all of it, a note says by number what was left
  out to save room, so nothing in a long conversation is lost. Every chat's agent has the tool, even with sub-agents
  turned off.

### Changed

- A chat that comes back to an agent goes on in that agent's own conversation, and the agent is given only what it
  missed: what was said and done with the other agents since its last turn. Before, it was given the whole
  conversation again in a new one (up to about 15k tokens each time). Each agent and account keeps its own
  conversation in the chat. One that can't be opened any more (deleted, or an agent that can't reopen one) is given
  the whole conversation instead, as before, and the chat says so.

### Fixed

- `arco update` no longer takes an arco installed by a Linux distribution's package (the AUR's `arcocode-bin`) or by
  Nix for one of its own: it leaves it to that package manager, as it does Homebrew's, Scoop's and WinGet's, and says
  the command to update with (`brew upgrade arcocode`, `scoop update arcocode`, `winget upgrade rishhabhx.arcocode`).
- A chat no longer loses a reply when its agent starts a new conversation and names a reply the way an earlier one
  was named (some agents count their ids from 1 in each process).
- A chat's replies after a switch to another model of the same agent are labelled with that model, not the one before.
- A chat on an agent over ACP no longer shows the agent's earlier messages again when it reopens its conversation
  (ACP agents replay it while loading).

## [0.2.7] - 2026-12-09

### Added

- Tasks across several repositories. In a folder that holds several (a frontend, a backend and an admin, each with
  its own history), `arco new --repos fe,be` (or space on the repos in the dashboard's new-session form, or the
  arco agent's `repos`) gives a task a folder of its own there, `.arco/tasks/<title>`, with a worktree of each
  repository on one branch, laid out as in the folder. Its agent works across them as it would in the folder
  itself, the folder's instructions and documents still around it (Claude Code gets the folder with `--add-dir`).
  Each repository's setup runs in its worktree. Diffs show each repository's folder before its paths; checkpoints
  and rewinds cover all of them; `arco merge` merges all of them or, on a conflict in any, none; `arco pr` opens a
  pull request in each one that changed; removing it takes every worktree and the folder, and keeps the branches.
  `[workspace] repos` in the folder's `arco.toml` names the default ones. `arco review` gives the reviewer a folder
  like the task's, a snapshot of each repository, and asks it to check that their changes fit together. `arco stack`
  builds the integration branch in each repository the sessions changed; a task that conflicts in any of them is
  left out of all. arco watches the task's pull request in each repository (`arco pr --watch`): news names the
  repository, and the task is done once each one is merged.
- A new worktree gets every untracked env file of the main checkout (`.env`, `.env.local`, `apps/web/.env`…), not
  only the ones `[worktree] copy` names; `[worktree] env = false` turns that off. `[worktree] base` sets the branch
  new worktrees start from.

### Fixed

- arco's lines in a session's terminal while it warms a worktree (`[worktree] warm`) end their line properly.
- A session you removed no longer comes back as an agent arco didn't start. Its conversation stays where its agent
  keeps it, so a session that worked in a folder that's still there (not a worktree of its own) was listed again,
  for up to 12 hours, as an outside agent that `x` couldn't remove. The same goes for a conversation a session left
  behind (Claude Code's `/clear`, a chat moved to another agent).
- On Windows, removing a session no longer fails with "EBUSY: resource busy or locked" when its agent, or git, still
  holds its worktree for a moment after stopping: arco tries again for a few seconds.

### Changed

- `x` (and `arco rm`) on an agent arco didn't start takes it off the list instead of refusing. arco doesn't stop or
  delete it: it's listed again if its conversation goes on. One still at work stays listed.
- The arco agent goes on in the session a request follows on from (commit what it made, fix what it left) instead of
  starting a new one each time, and asks when it can't tell. Once work is over it offers to remove those sessions,
  with its new `remove_session` tool, which never removes one at work or with uncommitted changes. Its lists say which
  repository each session works in.

## [0.2.6] - 2026-12-08

### Changed

- `arco agent` opens the arco agent's chat in the dashboard, instead of attaching to an agent's terminal. An arco
  agent from before (in a terminal) is replaced by a chat the first time it's opened, in the Agent tab too, where
  writing to it said "isn't a chat"; its old conversation stays in its session.
- The arco agent on Claude Code reads about a third of the tokens per message ("hi": about 12k instead of 37k): it
  starts with arco's tools, reading files and writing its notes, and without Claude Code's coding tools, your
  plugins, skills, hooks and other MCP servers, which it doesn't use (it gives the work to sessions). Its notes are
  kept in arco's folder, never in a project it runs in. A turn's tokens say how many were cached (read again at a
  fraction of the price).

### Added

- Every account's plan limits, Claude Code's too: the Accounts tab shows each account's email and plan, and a meter
  for each limit window (5 hours, weekly) with when it resets, on every account. arco asks Claude Code and Codex
  themselves, without a prompt, so no model is called (Claude Code's usage request, Codex's app-server), at most
  every five minutes while a screen shows them (`r` asks now); Antigravity's come from `agy usage`. A session's
  details (`3` on the dashboard) say whom its account is signed in as, and show its account's limits when the
  session's own record has none, as Claude Code's never do. Agents choosing an account (`--account auto`, a
  hand-off, auto-continue) see these limits too.
- The arco agent is a chat arco draws itself, instead of an agent's own terminal UI: its replies as they're
  written, its thinking, each tool call with how it went, and what it asks to run (`y` allows it, `a` from now on,
  `n` says no). `w` chooses what it runs on: any installed agent, its accounts (with whom each is signed in as and
  how much of its limits is used), the models that account offers, and the effort; mid-conversation too. The same
  agent and account go on with their own conversation; another agent is given the conversation so far. Each reply
  says which agent and model wrote it, and a line marks where it moved. The agent runs in its own protocol
  (Claude Code's stream-json, Codex's app-server, ACP for the rest), on the account's own sign-in.
- Every project has its own arco agent, first in its dashboard's list, there before it's needed (it costs nothing
  until it's written to); the Agent tab keeps arco's own, for all your projects. The sessions an arco agent starts
  appear in its chat with how each is doing (`o` or a click opens one) and in the project's list as they're made, and
  it's told when each finishes or needs you. `arco agent --here` opens this folder's; `arco agent say <message>`
  asks it from a script and prints its answer.
- Ask an agent in its own chat to switch, and arco does it: "switch to codex", "use opus", "go on with my work
  account". Every agent arco starts can move its conversation (a `move_conversation` tool), and does once the turn
  that asked ends. Another model or account of the same agent goes on with the same conversation in the same
  session; another agent takes the work over in a new session in the same worktree, given the whole conversation,
  and the old session closes ("handed off" in the list). The dashboard follows the work to the new session, still
  typing into it if you were.

## [0.2.5] - 2026-12-07

### Fixed

- Updating arco (`arco update`, or the dashboard's update screen) no longer fails on a slow or unsteady connection.
  The download used to have ten minutes to arrive in one piece; a dropped connection ("ECONNRESET: The socket
  connection was closed unexpectedly") or a slow line lost all of it. Now it comes into arco's home as it arrives,
  a dropped or stalled connection is asked for the rest, and what came is kept, so trying again carries on from
  there. The dashboard shows how far it is, how fast it comes and how long is left (and the percentage in the
  header); `arco update` shows the same on one line. arco's font downloads the same way.
- Errors reaching the npm registry say what went wrong in a few words, without the runtime's advice about
  `verbose: true`.

## [0.2.4] - 2026-12-07

### Added

- arco's own font, OpenMono Nerd (by Anomaly, SIL Open Font License): `arco font install` downloads it from its
  release (checksum checked) and installs it for you only, no administrator needed, then switches arco to Nerd Font
  icons; `arco font use` makes it Windows Terminal's font, keeping a copy of its settings; `arco font restore` puts
  back the font and icons it replaced. Nothing is downloaded unasked: the dashboard offers it once on a screen of its
  own (not now: again in a week; or never), showing the font and arco's icons as they are now beside how they'd be,
  and gets and applies it only if you say so. Windows Terminal changes at once, and the same screen puts it back.
  Settings (Display, `F`) opens it any time.
- The dashboard says when a newer arco is out: it asks the npm registry for arco's latest
  version as it starts and every six hours (nothing else is sent), says so in the header of every tab, and once per
  version shows a screen to update now, not now, or skip that version. Updating runs `arco update`'s steps without
  leaving the dashboard while agents keep running; then "restart now" opens the new arco in the same terminal, and the
  daemon follows as soon as no agent is mid-turn, its agents continuing where they were. An update installed from
  another terminal is noticed too. Settings has an Updates card: the version, how arco was installed, and switches to
  stop looking (`v`, `[updates] check`) or to install updates on their own and only ask to restart (`y`,
  `[updates] auto`, off by default).
- The arco agent: a chat with one of your agents that runs arco for you (the Agent tab, `6`, or `arco agent` in a
  terminal). Ask it what's going on, to start work in your projects on a chosen agent, account and model, to wait on
  sessions, send them more, review, hand off or merge them. It's told in its chat when a session it started finishes
  or needs you, so it can tell you. It runs in arco's own folder with its instructions and notes; its agent, account
  and model are the "arco agent" row in Settings (`arco settings set agent …`). On Claude Code it asks you before
  merging, stopping, switching, handing off or running another arco command; `--new` starts a fresh conversation.
- Auto-continue: a session that hits its plan's usage limit can go on by itself with the next account in a list you
  keep (Settings, "At its usage limit": `w` turns it on, `W` edits the list; or `arco settings continue`). On another
  account of its provider (Claude Code, Codex), or another model, the same conversation resumes there and is told to go
  on; on another agent, that agent takes the work over with the whole conversation. Accounts at their limit, signed
  out or not installed are passed over, and the session's own resume at the reset is called off. With none free it
  waits for the reset as before. Off by default, and per session with `e` (`--auto-continue`): it spends another
  account's plan, so check each provider's terms on using several accounts.
- An agent can start a sub-agent on a chosen account of yours (`account` in its arco tools, `arco spawn --account`),
  and a new `list_accounts` tool tells it which accounts are signed in, how much of each one's limit is used (or
  until when it's out), and the models each offers.

### Changed

- The Settings tab scrolls (the wheel, or PageUp and PageDown), with room between its cards, so the Display card
  (icons and font) is in reach again; a profile's choices open right under its table.
- arco's line is now "parallel coding agents, orchestrated": on the start screen, in `arco help`, the README and npm.
- The start screen boots like a terminal: each step types out with when it happened (the daemon, sessions, accounts,
  agents installed, projects, the arco agent), then Enter starts.
- The dashboard answers the mouse everywhere: a click on a tab or a view opens it, a click on a row selects it (on
  the selected one, it opens it, as Enter does), and a click on a setting, a choice or a dialog's field sets or
  focuses it; the wheel moves through lists. A drag selects text to copy instead.
- Esc on the home tabs no longer goes back to the start screen: it shows arco code over a field of shuffling pixels,
  the pickaxe swinging now and then; any key goes back.
- A Claude Code session started without a prompt shows as waiting at its prompt once it has started, instead of
  starting until its first turn, and no longer as needing your input once a dialog before it (folder trust, first-run
  setup) is answered.
- A hand-off (`arco handoff`, or `w` on the dashboard to another agent) gives the next agent the whole conversation so
  far: every request, answer and tool call, read from the agent's own record (Claude Code, Codex, OpenCode,
  Antigravity) into `.arco/conversations/<id>.md` in the worktree, which git doesn't see. It starts by reading it,
  instead of from a note about the task. `arco handoff` takes `--effort`, and the old session no longer resumes by
  itself when its limit resets.
- A session at its usage limit says on the dashboard that `w` moves it to another account, model or agent.
- An account at its plan's limit is passed over when arco picks one (`--account auto`, a hand-off), until the limit
  resets.

### Fixed

- Copying from the dashboard works: drag over any text (an agent's terminal too) and it's copied when you let go,
  or press Ctrl+C with it selected. Ctrl+C with nothing selected no longer closes the dashboard at once: it asks for
  a second press (in an agent's terminal it still interrupts the agent).
- A session's diff no longer fails with "permission denied" when another program (an editor, a formatter, an
  antivirus) has one of its files open for a moment: the file is tried again, and one still in use shows as it was,
  and the diff says so.

## [0.2.3] - 2026-12-06

### Changed

- Agents' hooks run `arco-hook`, a small native program installed beside `arco`, instead of arco itself: each
  hook takes about half the time (24 ms instead of 50 on Windows), next to no CPU (31 ms before) and 5 MB of
  memory instead of 27. Every agent waits on its hooks at each prompt and turn. Codex asks once to trust arco's
  hooks again, since their command changed: `arco hooks install --agent codex`.

- Claude Code sessions arco didn't start show Claude's own status: working, waiting, or needing you on a permission
  or a question, even without arco's hooks installed. One whose Claude is closed shows as idle at once, instead of
  waiting for up to 45 minutes.

### Fixed

- A Grok Build session no longer keeps saying it needs you after its permission prompt was answered, when grok's
  report of the prompt arrives late.
- The Windows installer (`install.ps1`) works when Git's `tar` comes before Windows' own on the PATH.
- An OpenCode session no longer shows "starting" through its whole first turn when arco read OpenCode's records
  before the session showed anything (seen on Linux).
- Attaching to a session shows its screen exactly as it is: no stray `-` at the start of an empty row, and the
  cursor where the program left it (it could be a column short, or at the top left in origin mode).

## [0.2.2] - 2026-12-06

### Changed

- Commands finish about twice as fast (`arco ls` about 45 ms on Windows): a command exits as soon as its output is
  out, and loads only the code it runs.
- An unknown command is refused before the daemon is started for it.

### Fixed

- An option that takes a value, given without one (`arco new --model`), is a usage error instead of sending `true`
  to the daemon.
- Agent names and task types are checked where they're typed in `arco review`, `handoff`, `spawn`, `triage` and
  `skills scout`, as `arco new` already did.
- `arco --help` shows `arco send --keys` escapes as written (`"1\r"`, `"\e"`).

## [0.2.1] - 2026-12-06

### Changed

- Faster starts: commands in about half the time, agent hooks in a quarter (about 50 ms), and the dashboard's start
  screen in about 130 ms instead of 340.
- The daemon uses far less memory: its first read of agents' records peaks at about 90 MB instead of 600, and it
  stays responsive while it reads.

### Fixed

- arco failed to start in a folder whose `bunfig.toml` has a preload, and read that folder's `.env` into the daemon
  and every agent after it.
- Naming a task with a cheap model no longer leaves a Claude conversation behind that showed up as a session.
- On Windows, a timed-out command (an agent's `--version`, a sign-in check) could hang doctor, Accounts, naming and
  plugin installs while a process it started lived on.
- Ctrl+] didn't detach `arco attach` when it arrived together with other keys, or on Windows after a session's
  console asked the terminal for key records.

## [0.2.0] - 2026-12-06

### Added

- Sessions continue after the daemon restarts (`arco daemon restart`); the dashboard and `arco attach` follow them.
- An agent held by its usage limit continues a minute after the limit resets (`arco resume --at-reset`).
- Notifications when an agent needs you (desktop, terminal bell, ntfy, webhook), and keeping the computer awake while
  agents work.
- Pull request watching: arco reads a session's pull request and hands its news to the agent (`arco pr --watch`).
- A checkpoint at the end of every turn: `arco turns`, `arco rewind`, and stepping through turns in the diff view.
- Snoozing sessions, and `arco clean` for finished work's worktrees.
- Queued follow-ups, one task for several agents, Ctrl+K, project scripts, and `arco triage`.
- Schedules: a prompt or pipeline that starts on its own, every so often.
- Opt-in naming: a new task's title and branch from a cheap model.
- Each session's own settings (`e` in the dashboard) and every session's defaults in Settings.
- GitHub releases with each platform's archive and checksums.

### Changed

- Agents with a newer release are said, and updated only by the installer that owns them.
- Settings saved apply at once.

## [0.1.0] - 2026-12-05

First release.

- Claude Code, Codex, OpenCode, Antigravity, Grok Build, any ACP agent, or a shell, side by side, each in its own
  git worktree, in one dashboard; agents keep running when the dashboard closes.
- Agents arco didn't start (other terminals, editors) shown with their status and usage.
- Several accounts per agent, gateway accounts, and switching a running conversation to another account or model.
- Diffs, conflict prediction between sessions, merge, stack, sync, pull requests, review by another agent, handoff.
- Sub-agents an agent starts through arco's tools, pipelines, and a queue per account.
- Usage, plan limits and activity, with where each number came from.
- Skills and plugins for every agent from one place, and `arco init` for a repository.
- One executable per platform, installed with npm (`arcocode`) or the install scripts, with `arco update`.
