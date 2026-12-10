/** arco's options that take a value, and its help text. */

export const VALUE_FLAGS = [
  "auto",
  "session",
  "agents",
  "repos",
  "rm",
  "for",
  "until",
  "continue-after-restart",
  "resume-at-reset",
  "notify",
  "watch-pr",
  "auto-continue",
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
  "job",
  "method",
  "into",
  "message",
  "from",
  "approve",
  "name",
  "type",
  "effort",
  "parent",
  "timeout",
  "scope",
  "label",
  "minutes",
  "url",
  "relay",
  "host",
  "a",
  "t",
  "m",
]

export const HELP = `arco - parallel coding agents, orchestrated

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
      --repos a,b|all  in a folder of several repos (not one itself): a task across these, in a folder
                      of its own there (.arco/tasks/<title>) with a worktree of each on one branch,
                      env files copied; default: [workspace] repos in the folder's arco.toml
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
  arco pr status|logs|rerun|update|merge <id> [--repo r]
                                its pull request on GitHub: how it stands; the failed checks' logs (--job
                                name); run them again; bring the base in (--rebase); merge the head it's at
                                (--method squash|merge|rebase, --auto: once required checks pass)
  arco review <id> [--agent a] [--account x] [--auto-apply]
  arco review apply <review-id> send a finished review back to the author
  arco handoff <id> [--agent a|auto] [--account x] [--model m] [--effort e] [--acp] [--message note]
                                stop the agent and continue its task with another one in the same worktree,
                                given the whole conversation so far (.arco/conversations/<id>.md there)
  arco switch <id> [--account x] [--model m|default] [--effort e|default] [--force]
                                go on with the same conversation on another account of the same provider
                                (Claude Code, Codex), or with another model or effort; between turns
  arco agent [say "<message>"] [--here | --project dir] [--new] [--agent a] [--account x] [--model m] [--effort e]
  arco agent stop | agent status
                                the arco agent: a chat with one of your agents that runs arco for you
                                (starts sessions, watches them, says what's going on), opened in the dashboard;
                                say asks it and prints its answer; --here is this folder's project's own;
                                its agent, account and model: arco settings set agent … (or w in its chat);
                                --new starts a fresh conversation
  arco spawn "<task>" [--build] [--type t] [--agent a] [--account x] [--model m] [--effort e] [--title t] [--parent id]
                                start a sub-agent under this session (from inside an arco session, or --parent):
                                research (default) reads your checkout and reports; --build works in its own worktree
  arco wait [id...] [--any] [--timeout s]   wait for sub-agents to finish; prints what they found and changed
  arco result <id>              a sub-agent's full final message and changed files
  arco pull <id>                merge a build sub-agent's changes into the parent's checkout (uncommitted)
  arco mcp                      the arco tools over MCP on stdio (every agent arco starts gets them)
  arco mcp install|status|uninstall [--agent a]
                                add arco to the agents' own config (an "arcocode" MCP server), so a Claude
                                Code, Codex, OpenCode, agy or grok you start anywhere can run arco's sessions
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
              [--watch-pr on|off] [--auto-continue on|off]
                                what every session does by default after a restart, at a usage limit,
                                and whether it tells you when it needs you
  arco settings session <id> [--continue-after-restart …] [--resume-at-reset …] [--notify on|off|default]
              [--auto-continue on|off|default]
                                one session's own choices (the dashboard: e)
  arco settings continue [add <account> [--model m] [--effort e] | rm <n> | move <n> <to> | clear] [--auto on|off]
                                where a session at its usage limit goes on, in order (auto-continue): the
                                same conversation on another account, else another agent given all of it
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
  arco serve [on [--tailscale | --url <address>] [--relay <address> | --no-relay] | off]
                                whether paired devices (phones, browsers, other machines) can reach this
                                one; it listens on this machine only: --tailscale gives it an HTTPS
                                address on your tailnet, --url names a tunnel of your own, --relay a
                                relay that carries devices' connections end to end encrypted; every
                                device signs in with its own key
  arco pair [--scope read|operate|full] [--label phone] [--minutes 5]
                                a one-time link a device pairs with; operate (the default) can run and
                                answer agents but not type into terminals; full can do everything
  arco devices [rm <id> | rename <id> <name>]
                                the devices paired with this machine; rm revokes one at once
  arco hosts [add '<link>' [--name n] [--url u] | rm <name>]
                                the machines this one is paired with; then arco --host <name> runs any
                                command or the dashboard on that machine
  arco daemon run|start|stop|restart|status
                                restart: a fresh daemon (after an update); its agents continue where they were
  arco keys                     the keys of the dashboard and the chat, by name; move them in
                                ~/.arco/keybindings.json ({ "session.merge": "M" }, null takes one away)
  arco doctor                   check agents, git, terminal, and daemon
  arco font [install [--force] | use | restore]
                                arco's font, OpenMono Nerd (SIL OFL, openmono.com): whether it's installed;
                                install downloads it for you only and turns on Nerd Font icons; use makes it
                                Windows Terminal's font (its settings kept first); restore puts back the
                                font and icons it replaced
  arco agents [update [agent]]  the coding agents installed here, their versions and the latest;
                                update one (or every outdated one) through the package manager that
                                installed it (npm, bun, pnpm); others say how to update them
  arco triage ["what went wrong"] [--agent a] [--model m]
                                your own agent reads arco's logs and state, finds the likely cause and
                                drafts an issue in ~/.arco; it changes and posts nothing without asking
  arco update [latest|next|<version>] [--check]
                                install another arco release with whatever installed this one (npm,
                                bun, pnpm, yarn, or the install scripts); --check only looks. the
                                dashboard says when one is out ([updates] check, auto in config.toml)

Global options: --json  --help  --host <name> (a paired machine, also ARCO_HOST)`
