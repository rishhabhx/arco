/**
 * what each daemon request needs from a remote device. a connection over the local socket or pipe is the OS user
 * and may do everything; a device paired over the network may do what its scopes allow:
 *
 * - read: see sessions, chats, diffs, usage, screens.
 * - operate: start, steer and stop agents, chat, answer them, review, merge and open pull requests.
 * - terminal: raw keys into an agent's terminal, plain shells, and project scripts. that is a shell as the OS user
 *   (without it, a device answers the prompt an agent waits on with a few keys, daemon.ts refused).
 * - admin: pair and revoke devices, accounts, settings, hooks, skills, plugins, stopping the daemon.
 * - local: only over the local socket (agents' hooks).
 *
 * every method is listed (the type checks it), so a new request can't be reached remotely by accident.
 */
import type { Method } from "../api.ts"

export type Scope = "read" | "operate" | "terminal" | "admin"
export type MethodScope = Scope | "local" | "none"

export const SCOPES: readonly Scope[] = ["read", "operate", "terminal", "admin"]

/** what `arco pair --scope` grants. */
export const GRANTS: Record<string, Scope[]> = {
  read: ["read"],
  operate: ["read", "operate"],
  full: ["read", "operate", "terminal", "admin"],
}

export function parseScopes(v: unknown): Scope[] | null {
  if (!Array.isArray(v) || v.length === 0) return null
  const out = [...new Set(v)].filter((s): s is Scope => SCOPES.includes(s as Scope))
  return out.length === v.length ? out : null
}

export const METHOD_SCOPES: Record<Method, MethodScope> = {
  // the daemon. auth and hello are what a connection says before anything else.
  auth: "none",
  hello: "none",
  subscribe: "read",
  "daemon.info": "read",
  "daemon.stop": "admin",
  "colors.set": "admin",
  hook: "local",

  // remote access itself.
  "remote.status": "read",
  "remote.set": "admin",
  "devices.list": "admin",
  "push.key": "read",
  "push.subscribe": "read",
  "push.unsubscribe": "read",
  "push.test": "read",
  "devices.pair": "admin",
  "devices.revoke": "admin",
  "devices.rename": "admin",

  // accounts.
  "account.list": "read",
  "account.overview": "read",
  "account.probes": "read",
  "agents.detect": "read",
  "agents.models": "read",
  doctor: "read",
  "usage.summary": "read",
  "account.add": "admin",
  "account.default": "admin",
  "account.login": "admin",
  "account.logout": "admin",
  "account.remove": "admin",
  "account.setKey": "admin",

  // the arco agent.
  "agent.get": "read",
  "agent.session": "operate",
  "agent.start": "operate",
  "session.report": "operate",
  "session.wait": "read",

  // changes.
  "conflicts.scan": "read",
  "pr.logs": "read",
  "pr.status": "read",
  "session.diff": "read",
  "session.turnDiff": "read",
  "session.turns": "read",
  "pr.merge": "operate",
  "pr.rerun": "operate",
  "pr.update": "operate",
  "review.apply": "operate",
  "session.merge": "operate",
  "session.pr": "operate",
  "session.review": "operate",
  "session.rewind": "operate",
  "session.stack": "operate",
  "session.sync": "operate",
  "session.watchPr": "operate",

  // chat.
  "chat.items": "read",
  "chat.mentions": "read",
  "chat.read": "read",
  "chat.answer": "operate",
  "chat.fork": "operate",
  "chat.interrupt": "operate",
  "chat.rewind": "operate",
  "chat.send": "operate",
  "chat.sendNow": "operate",
  "chat.start": "operate",
  "chat.target": "operate",
  "chat.withdraw": "operate",

  // projects.
  "project.list": "read",
  "issues.list": "read",
  "issue.get": "read",
  "repo.info": "read",
  "schedule.list": "read",
  "script.list": "read",
  "project.add": "operate",
  "project.init": "operate",
  "project.open": "operate",
  "project.remove": "operate",
  "project.rename": "operate",
  "schedule.run": "operate",
  "script.run": "terminal",

  // sessions. attaching reads; typing into the terminal needs terminal (checked on the channel).
  "activity.events": "read",
  "session.attach": "read",
  "session.claim": "read",
  "session.detach": "read",
  "session.events": "read",
  "session.get": "read",
  "session.list": "read",
  "session.resize": "read",
  "session.screen": "read",
  clean: "operate",
  "notify.test": "operate",
  "session.adopt": "operate",
  "session.create": "operate",
  "session.done": "operate",
  "session.handoff": "operate",
  "session.move": "operate",
  "session.prefs": "operate",
  "session.queue": "operate",
  "session.remove": "operate",
  "session.resume": "operate",
  "session.resumeAtReset": "operate",
  "session.send": "operate",
  "session.snooze": "operate",
  "session.stop": "operate",
  "session.switch": "operate",
  "session.update": "operate",

  // skills, plugins, hooks, agents' config: they change what every agent runs.
  "agentconfig.status": "read",
  "codexhooks.status": "read",
  "hooks.status": "read",
  "outside.status": "read",
  "plugins.inspect": "read",
  "plugins.list": "read",
  "skills.catalogs": "read",
  "skills.check": "read",
  "skills.inspect": "read",
  "skills.links": "read",
  "skills.list": "read",
  "skills.news": "read",
  "skills.search": "read",
  "skills.suggest": "read",
  "agentconfig.install": "admin",
  "agentconfig.uninstall": "admin",
  "codexhooks.review": "admin",
  "hooks.install": "admin",
  "hooks.uninstall": "admin",
  "outside.install": "admin",
  "outside.uninstall": "admin",
  "plugins.add": "admin",
  "plugins.remove": "admin",
  "plugins.sync": "admin",
  "skills.add": "admin",
  "skills.catalogs.add": "admin",
  "skills.catalogs.remove": "admin",
  "skills.refresh": "admin",
  "skills.remove": "admin",
  "skills.restore": "admin",
  "skills.scout": "admin",
  "skills.update": "admin",

  // work: pipelines and sub-agents.
  "pipeline.list": "read",
  "run.get": "read",
  "run.list": "read",
  "subagent.list": "read",
  "subagent.result": "read",
  "subagent.wait": "read",
  "run.start": "operate",
  "run.stop": "operate",
  "subagent.message": "operate",
  "subagent.pull": "operate",
  "subagent.start": "operate",
  "subagent.stop": "operate",
}

/** why a principal may not call a method, or null when it may. */
export function refusal(method: string, scopes: readonly Scope[] | "all"): string | null {
  if (scopes === "all") return null
  const need = (METHOD_SCOPES as Record<string, MethodScope | undefined>)[method]
  if (need === undefined) return `${method} isn't available to remote devices.`
  if (need === "none") return null
  if (need === "local") return `${method} is only available on this machine.`
  return scopes.includes(need) ? null : `This device can't ${method}: it needs the ${need} scope.`
}
