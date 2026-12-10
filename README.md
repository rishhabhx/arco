<div align="center">

<img src="assets/arco.svg" alt="arco code" width="720">

**Parallel coding agents, orchestrated.**

Run Claude Code, Codex, OpenCode, Antigravity, Grok Build and fx side by side,
each in its own git worktree, from one terminal.

[![npm](https://img.shields.io/npm/v/arcocode)](https://www.npmjs.com/package/arcocode) [![license](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

</div>

## Why arco

- **Parallel by default.** Every agent works in its own git worktree and branch, so agents never step on each other.
- **Everything in view.** See who is working, waiting for you, finished or failed, with live terminals, diffs, tokens, cost and plan limits.
- **The real agents.** Each agent runs its own interface in a real terminal. Attach from any terminal, as many views as you like; agents keep running when you close them all, and carry on where they were when arco restarts or updates.
- **Nothing slips past.** arco tells you when an agent needs you or finishes: a desktop notification, the terminal's bell, or your phone through ntfy. Agents started in other terminals and editors show up too, and you can adopt one to continue it in arco. The computer stays awake while agents work.
- **Review, then land.** Every turn is a checkpoint: see what one turn changed, or put the files back as they were after it. Agents review each other's work, conflicts are predicted before you merge, and merge, sync, stack and pull requests are one command each. arco watches each pull request: a failed check, a conflict or a reviewer's comment goes back to its agent, which can read the CI logs, run the checks again, bring the base in and merge only the head it checked.
- **Your subscriptions, every account.** Keep several logins per provider and move a conversation to another account or model mid-task. An agent that hits its plan's limit picks up again when the limit resets, or, with auto-continue on, goes on right away with the next account or agent in your list, given the whole conversation. Usage numbers say where they came from.
- **Agents that delegate.** Any agent can start sub-agents of any other kind, on any of your accounts, through arco's built-in tools.
- **The arco agent.** A chat that runs arco for you, drawn by arco itself: ask what's going on, have it start work on the agent, account and model you name, and it tells you when that work finishes or needs you. Every project has its own, first in its dashboard; the sessions it starts show up as it makes them. Change the agent, account, model or effort it runs on mid-conversation (`w`), and the conversation goes with it. Queue or steer while it works, mention files, sessions and pull requests with `@` and `#`, edit an earlier message or fork from a reply, and find anything it said.
- **Run arco from any agent.** `arco mcp install` gives the Claude Code, Codex or OpenCode you already use arco's tools, so it can start, watch, review and merge arco's sessions for you.
- **Agent-ready projects.** `arco init` sets up AGENTS.md, shared skills and MCP servers for every agent, and skills and plugins install from one place.
- **Local and private.** Everything runs on your machine: no account, no telemetry.

## Install

```sh
npm install -g arcocode
```

Without Node:

```sh
curl -fsSL https://cdn.jsdelivr.net/npm/arcocode/install.sh | sh     # macOS, Linux
irm https://cdn.jsdelivr.net/npm/arcocode/install.ps1 | iex          # Windows PowerShell
```

To try it once, run `npx arcocode`. Update any install with `arco update`; the dashboard says when a newer arco is
out and can update and restart on it for you.

arco needs git and at least one coding agent installed and signed in. `arco doctor` checks
everything. It runs on Windows, macOS and Linux (x64 and arm64).

arco looks its best in its own font, [OpenMono Nerd](https://openmono.com) (by Anomaly, on Iosevka, SIL Open Font
License). The dashboard offers it once, showing it beside your font, and downloads it only if you say so (Settings,
`F`, any time): for you only, with Nerd Font icons, and as Windows Terminal's font. `arco font install` and
`arco font use` do the same from a terminal, and `arco font restore` puts back what it replaced. In other terminals,
choose it in their settings.

## Quick start

```sh
cd your-repo
arco                                              # open the dashboard
arco new "fix the flaky auth test"                # start an agent in a new worktree
arco new "add pagination" --agent codex --review  # another agent reviews it when done
arco new "fix the flaky test" --agents claude,codex  # the same task, each in its own worktree
arco new "add search" --repos fe,be                 # in a folder of several repos: a worktree of each, one branch
arco ls                                           # every session, including ones arco didn't start
arco attach <id>                                  # work in its terminal (Ctrl+] detaches)
arco conflicts                                    # overlapping files and predicted merge conflicts
arco merge <id>                                   # land the work
```

## Agents

| Agent | Command |
| --- | --- |
| Claude Code | `claude` |
| Codex | `codex` |
| OpenCode | `opencode` |
| Google Antigravity | `agy` |
| Grok Build | `grok` |
| fx (macOS, Linux) | `fx` |

`arco new --acp` runs an agent over the [Agent Client Protocol](https://agentclientprotocol.com)
instead of its terminal interface, so arco answers its permission prompts and knows its exact status.

## Commands

| Area | Commands |
| --- | --- |
| Sessions | `new` `ls` `attach` `open` `send` `queue` `stop` `resume` `adopt` `done` `snooze` `rm` |
| Review and land | `diff` `turns` `rewind` `conflicts` `review` `merge` `sync` `stack` `pr` `handoff` |
| Accounts and usage | `account` `switch` `usage` `settings` |
| Sub-agents and pipelines | `spawn` `wait` `result` `pull` `run` `pipelines` |
| Projects | `project` `init` `scripts` `script` `schedules` `skills` `plugins` `hooks` |
| Maintenance | `clean` `doctor` `agents` `triage` `update` `daemon` |

`arco --help` lists every option. Commands are built for scripts and agents as much as for
people: `--json` prints one JSON document, stdout holds only the result, and exit codes are
0 (done), 1 (failed) and 2 (usage error).

## Configuration

A repository's `arco.toml` is shared with everyone who works on it:

```toml
[worktree]
copy = ["certs/dev.pem"] # untracked files copied into each new worktree (every .env* is, nested ones too)
setup = "bun install"    # runs before the agent starts
base = "main"            # the branch new worktrees start from (default: the current one)

[review]
agent = "auto"           # a different provider reviews by default
```

In a folder that holds several repositories (a product's frontend, backend and admin, each with its own history),
its own `arco.toml` can name the ones a task works across by default:

```toml
[workspace]
repos = ["fe", "be"]     # arco new there: a worktree of each, on one branch, in .arco/tasks/<title>
```

The task's agent works in that folder as it would in the folder itself; diffs, merges, stacks, pull requests and
their watching go repository by repository, and a review covers all of them at once.

Pipelines (build, review, fix, land, best-of-N), project scripts and schedules (a prompt or pipeline every night, say) live there too; `arco pipelines`, `arco scripts` and `arco schedules` list them.
Personal settings are in `~/.arco/config.toml`, and `arco settings` picks the agent, model and
effort for each kind of task.

## Development

```sh
bun install
bun run arco         # run from source
bun run test         # tests: real daemon, terminals and git
bun run lint         # formatting and lint rules (bun run format fixes them)
bun run build        # single executable in dist/
```

arco has a team of active maintainers, and high-value pull requests are always welcome.
[CONTRIBUTING.md](CONTRIBUTING.md) says how to send a change, and [ARCHITECTURE.md](ARCHITECTURE.md) how arco is put together.

## License

[MIT](LICENSE). arco's font, OpenMono Nerd, isn't part of arco: it's downloaded from its own release, under the
[SIL Open Font License 1.1](https://github.com/anomalyco/openmono/blob/HEAD/OFL.txt).
