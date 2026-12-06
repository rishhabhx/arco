/**
 * the Skills tab: skills and plugins for every agent, in three views (←→):
 *
 *   Installed  this project's skills (.agents/skills, shared through git) and this machine's
 *              (~/.agents/skills), where each came from and whether it changed; c checks for
 *              updates, u updates the selected one (U all), r restores the project's from its lock,
 *              x removes (twice). L: the project's links for Claude Code; on Windows without
 *              Developer Mode they're junctions git can't share, and L opens that setting.
 *   Discover   suggestions for this project from what it's built with, a search (/) of the
 *              catalogs and skills.sh, and what's new (n). ⏎ adds the selected skill to the project,
 *              g to this machine. R reads the catalogs again.
 *   Plugins    each agent's plugins, for its own login and each account; a adds one from a
 *              repository (owner/repo), x removes the selected one (twice).
 *
 * everything runs in the daemon (the same as `arco skills` and `arco plugins`); this only shows it.
 */
import { useKeyboard, useTerminalDimensions } from "@opentui/solid"
import { createMemo, createSignal, For, onMount, Show } from "solid-js"
import type { ArcoClient } from "@arco/core"
import { C, shortPath } from "../ui/theme.ts"
import { HomeHeader, TAB_KEYS, tabKey, type HomeTab } from "./tabs.tsx"
import { Card, CARD_CHROME } from "../ui/card.tsx"
import { fitHints } from "../ui/meters.ts"
import { click, rowClick } from "../ui/mouse.ts"

type View = "installed" | "discover" | "plugins"
const VIEWS: { id: View; label: string }[] = [
  { id: "installed", label: "Installed" },
  { id: "discover", label: "Discover" },
  { id: "plugins", label: "Plugins" },
]

interface SkillRow {
  name: string
  description: string | null
  scope: "global" | "project"
  source: string | null
  commit: string | null
  state: string
}
interface Hit {
  id: string
  name: string
  description: string | null
  official: boolean
  installs: number | null
  reasons?: string[]
  isNew?: boolean
}
interface PluginRow {
  agent: string
  account: string | null
  id: string
  enabled: boolean | null
}

const count = (n: number) =>
  n >= 1_000_000
    ? `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`
    : n >= 1_000
      ? `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}k`
      : String(n)

export function Skills(props: {
  client: ArcoClient
  cwd: string
  tab: HomeTab
  onTab: (t: HomeTab) => void
  onBack: () => void
  onQuit: () => void
}) {
  const dims = useTerminalDimensions()
  const width = () => Math.max(60, Math.min(126, dims().width - 4))
  const [view, setView] = createSignal<View>("installed")
  const [busy, setBusy] = createSignal<string | null>(null)
  const [toast, setToast] = createSignal<{ text: string; error?: boolean } | null>(null)
  const [confirm, setConfirm] = createSignal<string | null>(null)
  const flash = (text: string, error = false) => {
    setToast({ text, error })
    setTimeout(() => setToast((x) => (x?.text === text ? null : x)), 6000)
  }
  const fail = (what: string, e: any) => flash(`${what}: ${e?.message ?? e}${e?.next ? `  (${e.next})` : ""}`, true)
  /** runs a daemon request with a busy line; errors become a toast. */
  const work = async <T,>(label: string, f: () => Promise<T>): Promise<T | null> => {
    setBusy(label)
    try {
      return await f()
    } catch (e) {
      fail(label, e)
      return null
    } finally {
      setBusy(null)
    }
  }

  // ---- installed
  const [root, setRoot] = createSignal<string | null>(null)
  const [skills, setSkills] = createSignal<SkillRow[]>([])
  const [updates, setUpdates] = createSignal<Map<string, string>>(new Map())
  const [selI, setSelI] = createSignal(0)
  /** what a project's links are made as here: junctions on Windows without Developer Mode. */
  const [links, setLinks] = createSignal<"symlink" | "junction">("symlink")
  const loadSkills = async () => {
    const r = await work("reading skills", () => props.client.request("skills.list", { cwd: props.cwd }))
    if (!r) return
    setRoot(r.project?.root ?? null)
    setSkills([...(r.project?.skills ?? []), ...r.global])
    setLinks(r.links ?? "symlink")
  }
  /** L: links put right; on Windows without symlinks, Settings opens where Developer Mode is. */
  const fixLinks = async () => {
    const r = await work("putting the project's links right", () =>
      props.client.request("skills.links", { cwd: props.cwd, enable: links() === "junction" }),
    )
    if (!r) return
    setLinks(r.kind)
    const changed = (r.project?.changes ?? []).filter((c: any) => c.what !== "left").length
    if (r.opened)
      flash("Windows Settings opened: turn on Developer Mode (Windows asks you to confirm), then press L again")
    else if (r.kind === "junction") flash("Still junctions: Developer Mode is off, or symlinks are blocked here", true)
    else
      flash(
        changed
          ? `Links are symlinks git shares: ${changed} put right; commit .claude/skills`
          : "Links are symlinks git shares; nothing to change",
      )
    void loadSkills()
  }
  const selSkill = () => skills()[Math.min(selI(), Math.max(0, skills().length - 1))]

  // ---- discover
  const [mode, setMode] = createSignal<"suggest" | "search" | "news">("suggest")
  const [query, setQuery] = createSignal("")
  const [typing, setTyping] = createSignal(false)
  const [hits, setHits] = createSignal<Hit[]>([])
  const [stack, setStack] = createSignal<string[]>([])
  const [notes, setNotes] = createSignal<string[]>([])
  const [selD, setSelD] = createSignal(0)
  const selHit = () => hits()[Math.min(selD(), Math.max(0, hits().length - 1))]
  const suggest = async () => {
    setMode("suggest")
    const r = await work("finding skills that fit this project (the catalogs are read the first time)", () =>
      props.client.request("skills.suggest", { cwd: props.cwd }),
    )
    if (!r) return
    setStack(r.signals.map((s: any) => s.topic))
    setHits(r.suggestions)
    setNotes(r.notes)
    setSelD(0)
  }
  const search = async () => {
    const q = query().trim()
    if (!q) return
    setMode("search")
    const r = await work(`searching for ${q}`, () => props.client.request("skills.search", { query: q }))
    if (!r) return
    setHits(r.hits)
    setNotes(r.notes)
    setSelD(0)
  }
  const news = async () => {
    setMode("news")
    const r = await work("reading what's new", () => props.client.request("skills.news", { cwd: props.cwd }))
    if (!r) return
    setHits(
      r.skills.map((s: any) => ({
        id: `${s.source}/${s.name}`,
        name: s.name,
        description: s.description,
        official: s.official,
        installs: null,
        isNew: true,
      })),
    )
    setNotes(
      r.updates.length
        ? [`${r.updates.length} installed skill${r.updates.length > 1 ? "s have" : " has"} an update: U in Installed`]
        : [],
    )
    setSelD(0)
  }
  const add = async (h: Hit, global: boolean) => {
    if (!global && !root()) return flash("Not in a repository here: g adds it to this machine.", true)
    const r = await work(`adding ${h.name}`, () =>
      props.client.request("skills.add", { spec: h.id, cwd: props.cwd, global, names: [] }),
    )
    if (!r) return
    if (r.installed.length)
      flash(
        `Added ${h.name} to ${global ? "this machine" : "this project"}${r.audits[h.name]?.status === "unknown" ? " (not audited)" : ""}${r.notes?.length ? "; its link is a junction git can't share: L in Installed" : ""}`,
      )
    else flash(r.skipped.map((x: any) => `${x.name}: ${x.reason}`).join("; "), true)
    void loadSkills()
  }

  // ---- plugins
  const [plugins, setPlugins] = createSignal<PluginRow[]>([])
  const [pluginAgents, setPluginAgents] = createSignal<{ agent: string; installed: boolean; error: string | null }[]>(
    [],
  )
  const [selP, setSelP] = createSignal(0)
  const [source, setSource] = createSignal<string | null>(null)
  const loadPlugins = async () => {
    const r = await work("asking each agent for its plugins", () =>
      props.client.request("plugins.list", { cwd: props.cwd }),
    )
    if (!r) return
    const rows: PluginRow[] = []
    const agents: { agent: string; installed: boolean; error: string | null }[] = []
    for (const a of r.agents) {
      agents.push({ agent: a.agent, installed: a.installed, error: a.homes.find((h: any) => h.error)?.error ?? null })
      for (const h of a.homes)
        for (const p of h.plugins ?? []) rows.push({ agent: a.agent, account: h.account, id: p.id, enabled: p.enabled })
    }
    setPlugins(rows)
    setPluginAgents(agents)
  }
  const selPlugin = () => plugins()[Math.min(selP(), Math.max(0, plugins().length - 1))]

  onMount(() => void loadSkills())

  const switchView = (v: View) => {
    setView(v)
    setConfirm(null)
    if (v === "discover" && !hits().length && mode() === "suggest") void suggest()
    if (v === "plugins" && !plugins().length) void loadPlugins()
  }

  useKeyboard((key) => {
    // typing a search or a plugin source.
    if (typing() || source() !== null) {
      if (key.name === "escape") {
        setTyping(false)
        setSource(null)
      } else if (key.name === "return") {
        if (typing()) {
          setTyping(false)
          void search()
        } else {
          const spec = source()!.trim()
          setSource(null)
          if (spec)
            void work(`installing ${spec}'s plugin`, () =>
              props.client.request("plugins.add", { spec, cwd: props.cwd }),
            ).then((r: any) => {
              if (r)
                flash(
                  `${r.plugin}: ${r.results.map((x: any) => `${x.agent}${x.account ? ` (${x.account})` : ""} ${x.ok ? "✓" : `✗ ${x.detail}`}`).join(", ")}`,
                  !r.results.some((x: any) => x.ok),
                )
              void loadPlugins()
            })
        }
      }
      return
    }
    if (tabKey(key, props.tab, props.onTab)) return
    if (key.name === "escape") return props.onBack()
    if (key.name === "q") return props.onQuit()
    if (key.name === "left" || key.name === "right") {
      const i = VIEWS.findIndex((v) => v.id === view())
      return switchView(VIEWS[(i + (key.name === "right" ? 1 : VIEWS.length - 1)) % VIEWS.length]!.id)
    }
    if (busy()) return
    const v = view()
    if (v === "installed") {
      const s = selSkill()
      if (key.name === "up") return setSelI((i) => Math.max(0, i - 1))
      if (key.name === "down") return setSelI((i) => Math.min(skills().length - 1, i + 1))
      if (key.name === "c")
        return void work("checking for updates", () => props.client.request("skills.check", { cwd: props.cwd })).then(
          (u: any[] | null) => {
            if (!u) return
            setUpdates(new Map(u.map((x) => [`${x.scope}:${x.name}`, x.status])))
            const n = u.filter((x) => x.status === "update").length
            flash(n ? `${n} update${n > 1 ? "s" : ""}: u updates the selected one, U all` : "All up to date.")
          },
        )
      if (key.name === "u" || (key.sequence === "U" && key.shift)) {
        const all = key.sequence === "U"
        if (!all && !s) return
        const req = all
          ? { cwd: props.cwd }
          : { cwd: props.cwd, names: [s!.name], global: s!.scope === "global", project: s!.scope === "project" }
        return void work("updating", () => props.client.request("skills.update", req)).then((r: any) => {
          if (!r) return
          flash(
            [
              r.updated.length ? `Updated ${r.updated.map((x: any) => x.name).join(", ")}` : "Nothing to update",
              ...r.skipped.map((x: any) => `${x.name}: ${x.reason}`),
            ].join("; "),
          )
          setUpdates(new Map())
          void loadSkills()
        })
      }
      if (key.name === "r")
        return void work("restoring the project's skills", () =>
          props.client.request("skills.restore", { cwd: props.cwd }),
        ).then((r: any) => {
          if (!r) return
          flash(
            r.restored.length
              ? `Restored ${r.restored.join(", ")}`
              : r.problems.length
                ? r.problems.map((x: any) => `${x.name}: ${x.reason}`).join("; ")
                : "Every skill in skills-lock.json is here.",
            r.problems.length > 0,
          )
          void loadSkills()
        })
      if (key.sequence === "L") return void fixLinks()
      if (key.name === "x" && s) {
        const k = `${s.scope}:${s.name}`
        if (confirm() !== k) {
          setConfirm(k)
          return flash(`x again removes ${s.name} from ${s.scope === "global" ? "this machine" : "this project"}`)
        }
        setConfirm(null)
        return void work(`removing ${s.name}`, () =>
          props.client.request("skills.remove", { cwd: props.cwd, names: [s.name], global: s.scope === "global" }),
        ).then((r) => {
          if (r) flash(`Removed ${s.name}`)
          void loadSkills()
        })
      }
      return
    }
    if (v === "discover") {
      const h = selHit()
      if (key.name === "up") return setSelD((i) => Math.max(0, i - 1))
      if (key.name === "down") return setSelD((i) => Math.min(hits().length - 1, i + 1))
      if (key.sequence === "/") return setTyping(true)
      if (key.name === "s") return void suggest()
      if (key.name === "n") return void news()
      if (key.sequence === "R")
        return void work("reading the catalogs again", () => props.client.request("skills.refresh", {})).then(
          (r: any) => r && flash(`Read ${r.catalogs.length} catalogs: ${r.skills} skills`),
        )
      if (key.name === "return" && h) return void add(h, false)
      if (key.name === "g" && h) return void add(h, true)
      return
    }
    if (v === "plugins") {
      const p = selPlugin()
      if (key.name === "up") return setSelP((i) => Math.max(0, i - 1))
      if (key.name === "down") return setSelP((i) => Math.min(plugins().length - 1, i + 1))
      if (key.name === "a") return setSource("")
      if (key.name === "r") return void loadPlugins()
      if (key.name === "x" && p) {
        const k = `${p.agent}:${p.account}:${p.id}`
        if (confirm() !== k) {
          setConfirm(k)
          return flash(
            `x again removes ${p.id} from ${p.agent}${p.account ? ` (${p.account})` : ""} and its other accounts`,
          )
        }
        setConfirm(null)
        return void work(`removing ${p.id}`, () =>
          props.client.request("plugins.remove", { cwd: props.cwd, name: p.id, agents: [p.agent] }),
        ).then((r: any) => {
          if (r)
            flash(r.results.map((x: any) => `${x.agent}${x.account ? ` (${x.account})` : ""}: ${x.detail}`).join(", "))
          void loadPlugins()
        })
      }
    }
  })

  // ---- render
  const line = (s: string) => s.slice(0, width() - CARD_CHROME)
  const SkillLine = (p: { s: SkillRow; i: number }) => {
    const on = () => selI() === p.i && view() === "installed"
    const upd = () => updates().get(`${p.s.scope}:${p.s.name}`)
    const state = () => (p.s.state !== "tracked" ? p.s.state : upd() === "update" ? "update available" : "")
    return (
      <box
        backgroundColor={on() ? C.selection : undefined}
        paddingLeft={1}
        flexDirection="column"
        {...rowClick(on, () => setSelI(p.i))}
      >
        <text wrapMode="none">
          <span style={{ fg: on() ? C.accent : C.faint }}>{on() ? "› " : "  "}</span>
          <span style={{ fg: C.text }}>{p.s.name.slice(0, 33).padEnd(34)}</span>
          <span style={{ fg: C.dim }}>
            {(p.s.source ? `${p.s.source}${p.s.commit ? ` @${p.s.commit.slice(0, 7)}` : ""}` : "yours")
              .slice(0, 44)
              .padEnd(45)}
          </span>
          <span style={{ fg: state() === "update available" ? C.cyan : state() ? C.yellow : C.faint }}>{state()}</span>
        </text>
        <Show when={on() && p.s.description}>
          <text fg={C.dim} wrapMode="none">
            {line(`    ${p.s.description}`)}
          </text>
        </Show>
      </box>
    )
  }
  const project = createMemo(() =>
    skills()
      .map((s, i) => ({ s, i }))
      .filter((x) => x.s.scope === "project"),
  )
  const machine = createMemo(() =>
    skills()
      .map((s, i) => ({ s, i }))
      .filter((x) => x.s.scope === "global"),
  )

  const HitLine = (p: { h: Hit; i: number }) => {
    const on = () => selD() === p.i
    const tags = () =>
      [
        p.h.official ? "official" : "",
        p.h.installs != null ? `${count(p.h.installs)} installs` : "",
        p.h.isNew ? "new" : "",
      ]
        .filter(Boolean)
        .join(" · ")
    return (
      <box
        backgroundColor={on() ? C.selection : undefined}
        paddingLeft={1}
        flexDirection="column"
        {...rowClick(on, () => setSelD(p.i))}
      >
        <text wrapMode="none">
          <span style={{ fg: on() ? C.accent : C.faint }}>{on() ? "› " : "  "}</span>
          <span style={{ fg: C.text }}>{p.h.id.slice(0, 55).padEnd(56)}</span>
          <span style={{ fg: p.h.official ? C.green : C.dim }}>{tags()}</span>
        </text>
        <Show when={on() && (p.h.description || p.h.reasons?.length)}>
          <text fg={C.dim} wrapMode="none">
            {line(`    ${p.h.description ?? ""}`)}
          </text>
          <Show when={p.h.reasons?.length}>
            <text fg={C.faint} wrapMode="none">
              {line(`    because ${p.h.reasons!.join("; ")}`)}
            </text>
          </Show>
        </Show>
      </box>
    )
  }

  const hints = () => {
    if (typing()) return "type what you're looking for  ⏎ search  esc cancel"
    if (source() !== null)
      return "owner/repo, a git URL or a folder with plugin manifests  ⏎ install for every agent  esc cancel"
    const common = ["←→ view", TAB_KEYS, "esc back", "q quit"]
    if (view() === "installed")
      return [
        "↑↓ choose",
        "c check updates",
        "u update",
        "U update all",
        "r restore project's",
        "x remove",
        "L links",
        ...common,
      ].join("  ")
    if (view() === "discover")
      return [
        "↑↓ choose",
        "⏎ add to project",
        "g add to machine",
        "/ search",
        "s suggestions",
        "n new",
        "R read catalogs",
        ...common,
      ].join("  ")
    return ["↑↓ choose", "a add a plugin", "x remove", "r ask again", ...common].join("  ")
  }

  return (
    <box flexDirection="column" width="100%" height="100%" backgroundColor={C.bg}>
      <HomeHeader
        onTab={props.onTab}
        tab="skills"
        right={busy() ? `${busy()}…` : root() ? shortPath(root()!, 40) : ""}
      />
      <box flexGrow={1} flexDirection="column" alignItems="center" paddingTop={1}>
        <box flexDirection="column" width={width()}>
          <box flexDirection="row" height={1}>
            <For each={VIEWS}>
              {(v) => (
                <text wrapMode="none" {...click(() => switchView(v.id))}>
                  <span
                    style={{ fg: v.id === view() ? C.bg : C.dim, bg: v.id === view() ? C.accent : undefined }}
                  >{` ${v.label} `}</span>
                </text>
              )}
            </For>
          </box>
          <box height={1} />
          <Show when={view() === "installed"}>
            <Card
              title={root() ? "This project" : "This project (not in a repository here)"}
              icon="skills"
              hint={root() ? ".agents/skills · shared through git" : ""}
              width={width()}
            >
              <Show
                when={project().length}
                fallback={
                  <text fg={C.faint}>
                    {root()
                      ? "    none yet: → Discover suggests some"
                      : "    open the dashboard in a repository to see its skills"}
                  </text>
                }
              >
                <For each={project()}>{(x) => <SkillLine s={x.s} i={x.i} />}</For>
              </Show>
              <Show when={root() && links() === "junction"}>
                <text fg={C.yellow} wrapMode="none">
                  {line(
                    "    Claude's links are junctions (Windows Developer Mode is off): kept out of git here · L turns on symlinks",
                  )}
                </text>
              </Show>
            </Card>
            <Card
              title="This machine"
              icon="skills"
              hint="~/.agents/skills · every agent, every project"
              width={width()}
            >
              <Show
                when={machine().length}
                fallback={<text fg={C.faint}>{"    none yet: g on a skill in Discover adds it here"}</text>}
              >
                <For each={machine()}>{(x) => <SkillLine s={x.s} i={x.i} />}</For>
              </Show>
            </Card>
          </Show>
          <Show when={view() === "discover"}>
            <box flexDirection="row">
              <text fg={C.dim}>{"search  "}</text>
              <Show
                when={typing()}
                fallback={
                  <text fg={query() ? C.text : C.faint}>{query() || "/ to search the catalogs and skills.sh"}</text>
                }
              >
                <input
                  flexGrow={1}
                  focused
                  value={query()}
                  placeholder="react, postgres, testing…"
                  onInput={(v: string) => setQuery(v)}
                  backgroundColor={C.panel}
                  textColor={C.text}
                />
              </Show>
            </box>
            <Card
              title={
                mode() === "suggest"
                  ? "Suggested for this project"
                  : mode() === "news"
                    ? "New in the catalogs"
                    : `Matches for ${query()}`
              }
              icon="skills"
              hint={mode() === "suggest" && stack().length ? `built with ${stack().join(", ")}` : ""}
              width={width()}
            >
              <Show
                when={hits().length}
                fallback={
                  <text fg={C.faint}>
                    {busy()
                      ? "    …"
                      : mode() === "news"
                        ? "    nothing new since you last looked"
                        : "    nothing found"}
                  </text>
                }
              >
                <For each={hits()}>{(h, i) => <HitLine h={h} i={i()} />}</For>
              </Show>
              <For each={notes()}>
                {(n) => (
                  <text fg={C.faint} wrapMode="none">
                    {line(`    (${n})`)}
                  </text>
                )}
              </For>
            </Card>
          </Show>
          <Show when={view() === "plugins"}>
            <Card title="Plugins" icon="skills" hint="through each agent's own plugin command" width={width()}>
              <For each={plugins()}>
                {(p, i) => (
                  <box
                    backgroundColor={selP() === i() ? C.selection : undefined}
                    paddingLeft={1}
                    {...rowClick(
                      () => selP() === i(),
                      () => setSelP(i()),
                    )}
                  >
                    <text wrapMode="none">
                      <span style={{ fg: selP() === i() ? C.accent : C.faint }}>{selP() === i() ? "› " : "  "}</span>
                      <span style={{ fg: C.text }}>
                        {`${p.agent}${p.account ? ` (${p.account})` : ""}`.slice(0, 29).padEnd(30)}
                      </span>
                      <span
                        style={{ fg: p.enabled === false ? C.faint : C.text }}
                      >{`${p.id}${p.enabled === false ? "  (off)" : ""}`}</span>
                    </text>
                  </box>
                )}
              </For>
              <Show when={!plugins().length}>
                <text fg={C.faint}>
                  {busy() ? "    …" : "    none yet: a adds one (try GoogleChrome/modern-web-guidance)"}
                </text>
              </Show>
              <For each={pluginAgents().filter((a) => !a.installed || a.error)}>
                {(a) => (
                  <text fg={C.faint} wrapMode="none">
                    {line(`    ${a.agent}: ${a.installed ? `can't tell (${a.error})` : "not installed here"}`)}
                  </text>
                )}
              </For>
            </Card>
            <Show when={source() !== null}>
              <Card title="Add a plugin" icon="add" hint="⏎ install  esc cancel" width={width()} accent>
                <box flexDirection="row">
                  <text fg={C.dim}>{"source  "}</text>
                  <input
                    flexGrow={1}
                    focused
                    value={source() ?? ""}
                    placeholder="owner/repo"
                    onInput={(v: string) => setSource(v)}
                    backgroundColor={C.panel}
                    textColor={C.text}
                  />
                </box>
                <text fg={C.faint} wrapMode="none">
                  {line("Installed for every agent here that it has a manifest for, and each of their accounts.")}
                </text>
              </Card>
            </Show>
          </Show>
        </box>
      </box>
      <box height={1} flexDirection="row" backgroundColor={C.panelAlt} paddingLeft={1}>
        <Show
          when={toast()}
          fallback={
            <text fg={C.dim} wrapMode="none">
              {fitHints(hints(), dims().width - 2, 2)}
            </text>
          }
        >
          <text fg={toast()!.error ? C.red : C.green} wrapMode="none">
            {toast()!.text}
          </text>
        </Show>
      </box>
    </box>
  )
}
