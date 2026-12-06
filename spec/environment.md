# Environment

The environment variables arco reads and sets. An implementation of the daemon gives each the same meaning: the
tests depend on most of them to keep a test's arco apart from the user's.

## Where things are

| Variable | Meaning | Default |
| --- | --- | --- |
| `ARCO_HOME` | arco's state: the store, sessions, logs, config.toml | `~/.arco` |
| `ARCO_SOCKET` | the daemon's endpoint (protocol.md, Transport) | from `ARCO_HOME` |
| `ARCO_WORKTREES` | where new worktrees go: `<this>/<repo name>/<slug>` | `<repo>.arco/` beside the repository, or the `worktrees` setting |
| `ARCO_AGENTS_DIR` | the shared skills folder | `~/.agents` |
| `CLAUDE_CONFIG_DIR` | Claude Code's home (the default account's) | `~/.claude` |
| `CODEX_HOME` | Codex's home (the default account's) | `~/.codex` |
| `XDG_DATA_HOME`, `XDG_STATE_HOME` | OpenCode's data and state (the default account's) | the platform's |
| `ARCO_GEMINI_HOME` | Antigravity's `~/.gemini` | `~/.gemini` |
| `GROK_HOME` | Grok Build's home | `~/.grok` |

## How arco runs

| Variable | Meaning |
| --- | --- |
| `ARCO_SELF` | JSON argv that runs this arco (hooks and terminals arco sets up call it). Default: the executable, or `bun <cli main>` from source. |
| `ARCO_DAEMON_COMMAND` | JSON argv that runs the daemon in the foreground, used when a client starts one. Default: `ARCO_SELF` + `daemon run`. |
| `ARCO_DAEMON` | Set to `1` in the daemon's own environment. |
| `ARCO_DAEMON_FOREGROUND` | The daemon also writes its log to stderr. |
| `ARCO_BUILD` | `compiled`: behave as the compiled executable. |
| `ARCO_WATCH` | `0`: don't read agents' records; `managed`: only for arco's own sessions. |
| `ARCO_KEYSTORE` | `file`: keep gateway keys in files, not the system's credential store. |
| `ARCO_LINKS` | `junction`: link skills with directory junctions on Windows. |
| `ARCO_FRESH_PATH` | `0`: on Windows, don't read PATH again from the registry when an agent isn't found. |
| `ARCO_NOTIFY_LOG` | Write notifications to this file instead of showing them. |
| `NPM_CONFIG_REGISTRY` | The npm registry for updates. |

## Services arco reaches (tests point them at local stand-ins)

| Variable | Default |
| --- | --- |
| `ARCO_MODELS_URL` | arco's model list on jsDelivr |
| `ARCO_GITHUB_ORIGIN` | `https://github.com` (plugin and skill sources) |
| `ARCO_SKILLS_SH_ORIGIN` | `https://skills.sh` |
| `ARCO_GATEWAY_ORIGIN_<NAME>` | the gateway's own origin (`VERCEL`, `OPENROUTER`) |

## Timing (tests shorten them)

| Variable | Meaning | Default |
| --- | --- | --- |
| `ARCO_LIMIT_GRACE_MS` | wait after a usage limit resets before resuming | 60,000 |
| `ARCO_SCHEDULE_TICK_MS` | how often schedules are checked | 60,000 |
| `ARCO_PR_POLL_MS` | how often watched pull requests are read | 120,000 |
| `ARCO_AWAKE_GRACE_MS` | how long the computer is kept awake after agents stop | 60,000 |

## Set for sessions

Every session's process gets `ARCO_SESSION_ID` (its id), `ARCO_SOCKET` and `ARCO_HOME`, so `arco` commands and
arco's tools inside it reach the same daemon and know which session they're in. Some agents also get `ARCO_TOOLS`
(`1` when arco's tools are on). A run arco makes for its own use (naming a task) has `ARCO_HELPER`, so arco's own
hooks ignore it.

Before starting anything, the daemon drops variables that belong to the terminal or agent it was started from
(`cleanInheritedEnv` in `packages/core/src/platform/paths.ts`). Examples: `CLAUDECODE`, `CODEX_THREAD_ID`,
`ARCO_SESSION_ID`, `VSCODE_*`, `TERM_PROGRAM`, and colour switches such as `NO_COLOR`.
