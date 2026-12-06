/** commands for skills, plugins and agent hooks. */
import path from "node:path"
import { ArcoError } from "@arco/core/protocol"
import { attach } from "../attach.ts"
import { flagText, flagAgent, formatCount, out } from "./shared.ts"
import type { Ctx, CommandModule } from "./shared.ts"

/** arco hooks */
async function hooksCommand({ c, rest, flags, json }: Ctx): Promise<number> {
  const sub = (rest[0] ?? "status") as "status" | "install" | "uninstall"
  if (!["status", "install", "uninstall"].includes(sub))
    throw new ArcoError("unknown_command", `Unknown command arco hooks ${sub}.`, "arco hooks status")
  if (flags.agent === "codex") {
    // Codex: arco gives its hooks to its own sessions, once the account trusts them in Codex.
    if (sub === "uninstall") {
      throw new ArcoError(
        "invalid_arguments",
        "arco doesn't change what Codex trusts. Turn arco's hooks off in Codex's /hooks; arco then follows Codex as before.",
      )
    }
    const words: Record<string, string> = {
      trusted: "✓ trusts arco's hooks: exact status",
      untrusted: "not reviewed yet",
      changed: "trusts an earlier form of arco's hooks: review them again",
      disabled: "arco's hooks are turned off in /hooks",
    }
    const line = (f: any) =>
      `${f.account.padEnd(18)} ${f.error ? `✗ ${f.error}` : (words[f.state] ?? f.state)}\n${"".padEnd(19)}${f.file}`
    if (sub === "status") {
      const accounts: any[] = await c.request("codexhooks.status", {
        account: flagText(flags, "account") ?? null,
      })
      const hint = accounts.some((f) => f.state !== "trusted")
        ? `\n\nTrust them once per account: arco hooks install --agent codex${flags.account ? ` --account ${flags.account}` : ""}`
        : ""
      out(json, { agent: "codex", accounts }, () => accounts.map(line).join("\n") + hint)
      return 0
    }
    const r = await c.request("codexhooks.review", { account: flagText(flags, "account") ?? null })
    if (!r.session) {
      out(json, r, () => `${r.account} already trusts arco's hooks.`)
      return 0
    }
    const session = r.session
    if (process.stdout.isTTY && !json) {
      process.stderr.write(
        `Codex opens on its review of arco's hooks: trust them (Trust all and continue), and it closes.\n`,
      )
      await attach(session.id)
      const [after] = await c.request("codexhooks.status", { account: r.account })
      if (!after) return 1
      process.stdout.write(`${line(after)}\n`)
      return after.state === "trusted" ? 0 : 1
    }
    out(json, r, () => `Codex's review of arco's hooks is open in session ${session.id}: arco attach ${session.id}`)
    return 0
  }
  const configAgent = flagText(flags, "agent")
  if (configAgent !== undefined) {
    // agy and grok: arco's entries in their own config files (sessions add them as they start).
    const files: { file: string; state: string; changed: boolean; error?: string | null }[] = await c.request(
      `agentconfig.${sub}`,
      { agent: configAgent },
    )
    const words: Record<string, string> = {
      installed: "✓ arco's entry is in place",
      stale: "arco's entry runs another arco (arco hooks install --agent " + flags.agent + ")",
      missing: "no arco entry",
      invalid: "✗",
    }
    out(json, { agent: flags.agent, files }, () =>
      files
        .map(
          (f) =>
            `${words[f.state] ?? f.state}${f.error ? ` ${f.error}` : ""}${f.changed ? " (changed)" : ""}\n  ${f.file}`,
        )
        .join("\n"),
    )
    return files.some((f) => f.state === "invalid") ? 1 : 0
  }
  const files: any[] = await c.request(`hooks.${sub}`, { account: flagText(flags, "account") ?? null })
  out(json, { files }, () =>
    files
      .map((f) => {
        const state = f.error
          ? `✗ ${f.error}`
          : f.installed.length
            ? `✓ ${f.installed.length} hooks${f.stale.length ? ` (${f.stale.length} point at another arco: arco hooks install)` : ""}`
            : "not installed"
        const extra = [f.others ? `${f.others} of your own hooks kept` : "", f.backup ? `backup ${f.backup}` : ""]
          .filter(Boolean)
          .join(", ")
        return `${f.account.padEnd(18)} ${state}${extra ? `  (${extra})` : ""}\n${"".padEnd(19)}${f.file}`
      })
      .join("\n"),
  )
  return 0
}

/** arco plugins */
async function pluginsCommand({ c, rest, flags, json }: Ctx): Promise<number> {
  const sub = rest[0] ?? "ls"
  const cwd = process.cwd()
  const agentsOf = (v: unknown) =>
    typeof v === "string"
      ? v
          .split(",")
          .map((x) => x.trim())
          .filter(Boolean)
      : null
  const resultLine = (r: any) =>
    `  ${r.ok ? "✓" : "✗"} ${r.account ? `${r.agent} (${r.account})` : r.agent}: ${r.detail}`
  if (sub === "ls" || sub === "list") {
    const r = await c.request("plugins.list", { cwd })
    out(json, r, () => {
      const lines: string[] = []
      for (const a of r.agents) {
        if (!a.installed) continue
        for (const h of a.homes) {
          const who = h.account ? `${a.agent} (${h.account})` : a.agent
          lines.push(
            h.plugins === null
              ? `${who}: can't tell (${h.error})`
              : `${who}: ${h.plugins.map((x: any) => `${x.id}${x.enabled === false ? " (off)" : ""}`).join(", ") || "none"}`,
          )
        }
      }
      if (r.project)
        lines.push(
          "",
          `This project (arco.toml): ${r.project.plugins.map((x: any) => `${x.plugin} from ${x.source}`).join(", ") || "none"}`,
        )
      return lines.join("\n")
    })
    return 0
  }
  if (sub === "add") {
    const spec = rest[1]
    if (!spec)
      throw new ArcoError(
        "missing_argument",
        "Usage: arco plugins add <owner/repo | URL | folder> [--plugin p] [--agent a,b] [--project]",
        "arco plugins add GoogleChrome/modern-web-guidance",
      )
    const r = await c.request("plugins.add", {
      spec,
      cwd,
      plugin: flagText(flags, "plugin") ?? null,
      agents: agentsOf(flags.agent),
      project: Boolean(flags.project),
    })
    if (!r.results.some((x: any) => x.ok))
      throw new ArcoError(
        "not_installed",
        r.results.length
          ? r.results.map((x: any) => `${x.agent}: ${x.detail}`).join("\n")
          : `No agent here takes ${r.source}'s plugins.`,
      )
    out(json, r, () =>
      [
        `${r.plugin} from ${r.source}:`,
        ...r.results.map(resultLine),
        r.recorded ? "Recorded in arco.toml: commit it, and teammates run arco plugins sync" : "",
      ]
        .filter(Boolean)
        .join("\n"),
    )
    return 0
  }
  if (sub === "rm" || sub === "remove") {
    const name = rest[1]
    if (!name)
      throw new ArcoError(
        "missing_argument",
        "Usage: arco plugins rm <plugin> [--agent a] [--project]",
        "arco plugins ls",
      )
    const r = await c.request("plugins.remove", {
      cwd,
      name,
      agents: agentsOf(flags.agent),
      project: Boolean(flags.project),
    })
    out(
      json,
      r,
      () =>
        [
          ...r.results.filter((x: any) => x.detail !== "not installed").map(resultLine),
          r.unrecorded ? "Taken out of arco.toml" : "",
        ]
          .filter(Boolean)
          .join("\n") || `${name} isn't installed for any agent here.`,
    )
    return 0
  }
  if (sub === "sync") {
    const r = await c.request("plugins.sync", { cwd })
    out(
      json,
      r,
      () =>
        r.results.map((x: any) => `${x.plugin}: ${resultLine(x).trim()}`).join("\n") ||
        "Every plugin in arco.toml is here already.",
    )
    return r.results.some((x: any) => !x.ok) ? 1 : 0
  }
  throw new ArcoError("unknown_command", `Unknown command arco plugins ${sub}.`, "arco plugins ls")
}

/** arco skills */
async function skillsCommand({ c, rest, flags, json }: Ctx): Promise<number> {
  const sub = rest[0] ?? "ls"
  const global = Boolean(flags.global || flags.g)
  const cwd = process.cwd()
  const listOf = (v: unknown) =>
    typeof v === "string"
      ? v
          .split(",")
          .map((x) => x.trim())
          .filter(Boolean)
      : []
  const linksOf = (s: any) => {
    const ok = s.links.filter((l: any) => l.ok).map((l: any) => (l.account ? `${l.agent}:${l.account}` : l.agent))
    const bad = s.links.filter((l: any) => !l.ok).map((l: any) => (l.account ? `${l.agent}:${l.account}` : l.agent))
    return [ok.length ? `linked for ${ok.join(", ")}` : "", bad.length ? `no link for ${bad.join(", ")}` : ""]
      .filter(Boolean)
      .join("; ")
  }
  const skillLine = (s: any) => {
    const from = s.source ? `${s.source}${s.commit ? ` @${String(s.commit).slice(0, 7)}` : ""}` : "not from a source"
    const state = s.state === "tracked" ? "" : `  [${s.state}]`
    const desc = s.description ? `\n${"".padEnd(4)}${String(s.description).slice(0, 110)}` : ""
    return `  ${s.name.padEnd(30)} ${from}${state}${desc}`
  }
  const linkLines = (l: any): string[] => {
    if (!l) return []
    const words: Record<string, string> = {
      linked: "linked",
      symlink: "junction made a symlink",
      copy: "a copy of the skill made a link",
      "from-git": "link from git restored",
    }
    const done = l.changes.filter((c: any) => c.what !== "left")
    const lines = done.map((c: any) => `  ${c.name.padEnd(30)} ${words[c.what]}`)
    if (l.gitSymlinks === "turned on")
      lines.push("Git checks symlinks out as symlinks in this repository now (core.symlinks).")
    if (done.some((c: any) => c.what === "symlink" || c.what === "copy" || c.what === "from-git"))
      lines.push("Commit .claude/skills to share the links.")
    for (const c of l.changes.filter((c: any) => c.what === "left" && c.needsSymlinks))
      lines.push(`${c.name}: ${c.detail}`)
    return lines.length ? ["Links for Claude Code:", ...lines] : []
  }
  const auditWord = (a: any) =>
    !a
      ? ""
      : a.status === "pass"
        ? "audits pass"
        : a.status === "warn"
          ? "audit warnings"
          : a.status === "fail"
            ? "FAILED an audit"
            : "not audited"
  if (sub === "ls" || sub === "list") {
    const r = await c.request("skills.list", { cwd })
    const shown = { global: flags.project ? [] : r.global, project: global ? null : r.project }
    out(json, shown, () => {
      const parts: string[] = []
      if (shown.project)
        parts.push(
          `This project (${path.join(shown.project.root, ".agents", "skills")}):\n${shown.project.skills.map(skillLine).join("\n") || "  none yet: arco skills add <owner/repo>"}`,
        )
      if (!flags.project)
        parts.push(
          `This machine (~/.agents/skills):\n${shown.global.map(skillLine).join("\n") || "  none yet: arco skills add <owner/repo> -g"}`,
        )
      return parts.join("\n\n")
    })
    return 0
  }
  if (sub === "add") {
    const spec = rest[1]
    if (!spec)
      throw new ArcoError(
        "missing_argument",
        "Usage: arco skills add <owner/repo | URL | folder> [--skill a,b | --all | --list] [-g]",
        "arco skills add anthropics/skills --list",
      )
    if (flags.list) {
      const l = await c.request("skills.inspect", { spec, cwd, ref: flagText(flags, "ref") ?? null })
      out(json, l, () =>
        [
          `${l.source}${l.commit ? ` @${String(l.commit).slice(0, 7)}` : ""}: ${l.skills.length} skill${l.skills.length === 1 ? "" : "s"}`,
        ]
          .concat(
            l.skills.map(
              (s: any) =>
                `  ${s.name.padEnd(30)} ${auditWord(s.audit)}${s.internal ? " (internal)" : ""}\n${"".padEnd(4)}${String(s.description).slice(0, 110)}`,
            ),
          )
          .join("\n"),
      )
      return 0
    }
    const r = await c.request("skills.add", {
      spec,
      cwd,
      global,
      names: listOf(flags.skill),
      all: Boolean(flags.all),
      force: Boolean(flags.force),
      ref: flagText(flags, "ref") ?? null,
    })
    if (!r.installed.length && r.skipped.length) {
      throw new ArcoError("not_installed", r.skipped.map((x: any) => `${x.name}: ${x.reason}`).join("\n"))
    }
    out(json, r, () => {
      const lines = r.installed.map(
        (s: any) =>
          `Installed ${s.name} (${s.scope === "global" ? "this machine" : "this project"}, ${auditWord(r.audits[s.name])})${linksOf(s) ? `: ${linksOf(s)}` : ""}`,
      )
      for (const x of r.skipped) lines.push(`Skipped ${x.name}: ${x.reason}`)
      if (r.installed.some((s: any) => s.scope === "project"))
        lines.push(
          "Commit .agents/skills and skills-lock.json to share them; a clone gets them with: arco skills restore",
        )
      for (const n of r.notes ?? []) lines.push(`- ${n}`)
      return lines.join("\n")
    })
    return 0
  }
  if (sub === "rm" || sub === "remove") {
    const names = rest.slice(1)
    if (!names.length) throw new ArcoError("missing_argument", "Usage: arco skills rm <name...> [-g]", "arco skills ls")
    const r = await c.request("skills.remove", { cwd, global, names })
    if (!r.removed.length)
      throw new ArcoError(
        "not_found",
        `No skill ${r.notFound.join(", ")} ${global ? "on this machine" : "in this project"}.`,
        global ? "arco skills ls -g" : "arco skills ls",
      )
    out(json, r, () =>
      [`Removed ${r.removed.join(", ")}`, ...(r.notFound.length ? [`Not found: ${r.notFound.join(", ")}`] : [])].join(
        "\n",
      ),
    )
    return 0
  }
  if (sub === "check") {
    const u: any[] = await c.request("skills.check", {
      cwd,
      global,
      project: Boolean(flags.project),
      names: rest.slice(1),
    })
    const words: Record<string, string> = {
      current: "up to date",
      update: "update available",
      modified: "changed here",
      unknown: "can't tell",
    }
    out(
      json,
      { skills: u },
      () =>
        u.map((x) => `  ${x.name.padEnd(30)} ${words[x.status]}${x.note ? ` (${x.note})` : ""}`).join("\n") ||
        "No skills from a source to check.",
    )
    return 0
  }
  if (sub === "update") {
    const r = await c.request("skills.update", {
      cwd,
      global,
      project: Boolean(flags.project),
      names: rest.slice(1),
      force: Boolean(flags.force),
    })
    out(
      json,
      r,
      () =>
        [
          ...r.updated.map((s: any) => `Updated ${s.name} to ${String(s.commit ?? "").slice(0, 7) || "its latest"}`),
          ...r.skipped.map((x: any) => `Skipped ${x.name}: ${x.reason}`),
        ].join("\n") || "All up to date.",
    )
    return 0
  }
  if (sub === "restore") {
    const r = await c.request("skills.restore", { cwd, force: Boolean(flags.force) })
    out(json, r, () =>
      [
        r.restored.length
          ? `Installed ${r.restored.join(", ")} as skills-lock.json pins them`
          : "Every skill in skills-lock.json is here",
        ...linkLines(r.links),
        ...r.problems.map((x: any) => `${x.name}: ${x.reason}`),
      ].join("\n"),
    )
    return r.problems.length ? 1 : 0
  }
  if (sub === "links") {
    const r = await c.request("skills.links", { cwd, enable: Boolean(flags.enable) })
    out(json, r, () => {
      const lines: string[] = []
      if (r.kind === "symlink")
        lines.push(
          r.platform === "win32"
            ? "Links: symlinks (Developer Mode is on), which git shares as links."
            : "Links: symlinks, which git shares as links.",
        )
      else {
        lines.push(
          `Links: junctions. Windows makes symlinks only with Developer Mode${r.developerMode ? ", which is on, but making one still failed (an organization's policy can block it)" : ", which is off"}.`,
        )
        lines.push(
          "Git can't share a junction, so arco keeps them out of git on this machine (.git/info/exclude); a teammate's clone makes its own with arco skills restore.",
        )
      }
      if (r.project) lines.push(...linkLines(r.project))
      if (r.opened) {
        lines.push(
          "Opened Windows Settings (System > Advanced > For developers). Turn on Developer Mode there; Windows asks you to confirm, and it needs an administrator.",
        )
        lines.push("Next: arco skills links")
      } else if (r.kind === "junction" && r.platform === "win32") lines.push("Next: arco skills links --enable")
      return lines.join("\n")
    })
    return 0
  }
  const hitLine = (h: any) => {
    const tags = [h.official ? "official" : "", h.installs != null ? `${formatCount(h.installs)} installs` : ""]
      .filter(Boolean)
      .join(", ")
    return `  ${h.id.padEnd(48)} ${tags}${h.description ? `\n${"".padEnd(4)}${String(h.description).slice(0, 110)}` : ""}`
  }
  if (sub === "search") {
    const query = rest.slice(1).join(" ").trim()
    if (!query) throw new ArcoError("missing_argument", "Usage: arco skills search <words>", "arco skills search react")
    const r = await c.request("skills.search", { query, online: flags.online !== false })
    out(json, r, () =>
      [
        r.hits.map(hitLine).join("\n") || `No skills match "${query}".`,
        ...r.notes.map((n: string) => `(${n})`),
        r.hits.length ? `\nAdd one: arco skills add <owner/repo/name>` : "",
      ]
        .filter(Boolean)
        .join("\n"),
    )
    return 0
  }
  if (sub === "suggest") {
    const r = await c.request("skills.suggest", { cwd, online: flags.online !== false })
    out(json, r, () =>
      [
        `Built with: ${r.signals.map((x: any) => x.topic).join(", ") || "nothing arco recognised"}`,
        "",
        r.suggestions.map((h: any) => `${hitLine(h)}\n${"".padEnd(4)}because ${h.reasons.join("; ")}`).join("\n") ||
          "Nothing to suggest that isn't here already.",
        ...r.notes.map((n: string) => `(${n})`),
        r.suggestions.length ? "\nAdd one: arco skills add <owner/repo/name>" : "",
      ]
        .filter((x) => x !== "")
        .join("\n"),
    )
    return 0
  }
  if (sub === "news") {
    const r = await c.request("skills.news", { cwd, markSeen: true })
    out(json, r, () => {
      const lines: string[] = []
      if (r.updates.length)
        lines.push(
          "Updates for installed skills (arco skills update):",
          ...r.updates.map(
            (u: any) => `  ${u.name} (${u.scope === "global" ? "this machine" : "this project"}) from ${u.source}`,
          ),
        )
      if (r.skills.length)
        lines.push(
          `${lines.length ? "\n" : ""}New in the catalogs:`,
          ...r.skills
            .slice(0, 40)
            .map((x: any) => `  ${`${x.source}/${x.name}`.padEnd(48)} ${String(x.description).slice(0, 70)}`),
        )
      return lines.join("\n") || "Nothing new since you last looked."
    })
    return 0
  }
  if (sub === "refresh") {
    const r = await c.request("skills.refresh", { force: Boolean(flags.force) })
    const failed = r.catalogs.filter((x: any) => x.error)
    out(json, r, () =>
      [
        `Read ${r.catalogs.length - failed.length} catalogs: ${r.skills} skills.`,
        ...failed.map((x: any) => `  ${x.source}: ${x.error}`),
      ].join("\n"),
    )
    return 0
  }
  if (sub === "catalogs") {
    const op = rest[1]
    if (op === "add" || op === "rm" || op === "remove") {
      const source = rest[2]
      if (!source)
        throw new ArcoError(
          "missing_argument",
          `Usage: arco skills catalogs ${op} <owner/repo | git URL>`,
          "arco skills catalogs",
        )
      if (op === "add") {
        const r = await c.request("skills.catalogs.add", { source })
        out(json, r, () => `Added ${source}${r.error ? ` (couldn't read it: ${r.error})` : `: ${r.count} skills`}`)
        return 0
      }
      const r = await c.request("skills.catalogs.remove", { source })
      out(json, r, () => `Removed ${source} from the catalogs`)
      return 0
    }
    const r = await c.request("skills.catalogs")
    out(json, r, () =>
      r.catalogs
        .map(
          (x: any) =>
            `  ${x.source.padEnd(36)} ${x.official ? (x.owner ?? "official") : "yours"}  ${x.error ? `✗ ${x.error}` : x.indexedAt ? `${x.count} skills` : "not read yet"}`,
        )
        .join("\n"),
    )
    return 0
  }
  if (sub === "scout") {
    const s = await c.request("skills.scout", {
      cwd,
      agent: flagAgent(flags, "agent"),
      model: flagText(flags, "model"),
    })
    out(
      json,
      { session: s },
      () =>
        `Scouting in ${s.id} (${s.agent}${s.meta.model ? `, ${s.meta.model}` : ""}, read-only). Its findings: arco result ${s.id}   watch it: arco attach ${s.id}`,
    )
    return 0
  }
  throw new ArcoError("unknown_command", `Unknown command arco skills ${sub}.`, "arco skills ls")
}

export const commands: CommandModule["commands"] = {
  hooks: hooksCommand,
  plugins: pluginsCommand,
  skills: skillsCommand,
}
export const offline: CommandModule["offline"] = {}
