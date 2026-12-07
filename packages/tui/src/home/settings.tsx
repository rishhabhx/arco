/**
 * the Settings tab: for each kind of work (task type), the agent, account, model and effort it
 * gets; every session's defaults; notifications and keeping the computer awake; and the icons.
 * changes are saved to config.toml at once.
 */
import type { KeyEvent, MouseEvent, ScrollBoxRenderable } from "@opentui/core"
import { useKeyboard, useTerminalDimensions } from "@opentui/solid"
import { createMemo, createSignal, For, onMount, Show } from "solid-js"
import { createStore } from "solid-js/store"
import {
  AGENT_KINDS,
  EFFORT_AGENTS,
  listModels,
  loadSettings,
  loadUserConfig,
  paths,
  PROFILE_IDS,
  PROFILE_LABELS,
  saveNotify,
  savePower,
  saveSessionDefaults,
  SESSION_PREFS,
  setDefaultType,
  TASK_TYPES,
  updateProfile,
  type ArcoClient,
  type AgentKind,
  type AgentModels,
  type ProfileId,
  type SessionPref,
  type Settings as SettingsData,
} from "@arco/core"
import { AGENT_COLOR, C, shortPath } from "../ui/theme.ts"
import { Card, CARD_CHROME } from "../ui/card.tsx"
import { fileLead, icon, iconStyle, lead, setIconStyle } from "../ui/icons.ts"
import { fitHints } from "../ui/meters.ts"
import { whoIs, type AccountRow } from "../ui/accounts.ts"
import { PREF_TEXT } from "../ui/prefs.ts"
import { HomeHeader, TAB_KEYS, tabKey, type HomeTab } from "./tabs.tsx"
import { ContinueCard } from "./settings/continue.tsx"
import { ARCO_FONT, fontHowTo, fontStatus, installFont, useFontInWindowsTerminal } from "@arco/core/platform/font"
import { click, onClick } from "../ui/mouse.ts"

type Col = "agent" | "account" | "model" | "effort"
const COLS: Col[] = ["agent", "account", "model", "effort"]
interface Choice {
  value: string | null
  label: string
  hint?: string
}

export function Settings(props: {
  client: ArcoClient
  tab: HomeTab
  onTab: (t: HomeTab) => void
  onBack: () => void
  onQuit: () => void
}) {
  const dims = useTerminalDimensions()
  // room for the table and its longest hint inside a card.
  const width = () => Math.max(60, Math.min(126, dims().width - 4))
  const [settings, setSettings] = createSignal<SettingsData>(loadSettings())
  const fallback = loadUserConfig().agents.default
  const [row, setRow] = createSignal(0)
  const [col, setCol] = createSignal<Col>("agent")
  const [picker, setPicker] = createSignal<{ col: Col; choices: Choice[]; sel: number } | null>(null)
  const [typing, setTyping] = createSignal<string | null>(null)
  const [models, setModels] = createStore<Partial<Record<AgentKind, AgentModels>>>({})
  const [toast, setToast] = createSignal<{ text: string; error?: boolean } | null>(null)
  /** the tab's cards, in a box that scrolls (the wheel, or PageUp and PageDown). */
  let scroll: ScrollBoxRenderable | undefined
  /** the usage-limit card's list is being edited: it reads the keys. */
  const [editingContinue, setEditingContinue] = createSignal(false)
  const [accounts, setAccounts] = createSignal<AccountRow[]>([])
  onMount(() => void props.client.request("account.list", { status: true }).then(setAccounts, () => {}))
  /** what every session does unless set for it ([sessions]). */
  const [defaults, setDefaults] = createSignal(loadUserConfig().sessions)
  const PREF_KEYS: Record<string, SessionPref> = {
    c: "continueAfterRestart",
    u: "resumeAtLimitReset",
    n: "notify",
    p: "watchPr",
    w: "autoContinue",
  }
  const PREF_KEY_OF: Record<SessionPref, string> = {
    continueAfterRestart: "c",
    resumeAtLimitReset: "u",
    notify: "n",
    watchPr: "p",
    autoContinue: "w",
  }
  const [notify, setNotify] = createSignal(loadUserConfig().notify)
  const [power, setPower] = createSignal(loadUserConfig().power)
  const NOTIFY_KEYS = { o: "desktop", b: "bell", f: "finished" } as const
  const toggleNotify = (k: "desktop" | "bell" | "finished") => {
    try {
      const next = saveNotify({ [k]: !notify()[k] })
      setNotify(next)
      const what =
        k === "desktop" ? "desktop notifications" : k === "bell" ? "the dashboard's bell" : "also when a turn finishes"
      flash(`${what}: ${next[k] ? "on" : "off"}`)
    } catch (e: any) {
      flash(`notify: ${e?.message ?? e}`, true)
    }
  }
  const toggleAwake = () => {
    try {
      const next = savePower({ keepAwake: !power().keepAwake })
      setPower(next)
      flash(`keep the computer awake while agents work: ${next.keepAwake ? "on" : "off"}`)
    } catch (e: any) {
      flash(`power: ${e?.message ?? e}`, true)
    }
  }
  const toggleDefault = (k: SessionPref) => {
    try {
      const next = saveSessionDefaults({ [k]: !defaults()[k] })
      setDefaults(next)
      flash(`Every session: ${PREF_TEXT[k].name}, ${next[k] ? "on" : "off"} (one session's own: e in its dashboard)`)
    } catch (e: any) {
      flash(`sessions: ${e?.message ?? e}`, true)
    }
  }

  /** arco's font: installed, and what the terminal uses (core's platform/font.ts). */
  const [font, setFont] = createSignal(fontStatus())
  const [fontBusy, setFontBusy] = createSignal(false)
  let useArmed = false
  const getFont = () => {
    if (fontBusy()) return
    if (font().installed) return flash(`${ARCO_FONT.family} is installed already.`)
    setFontBusy(true)
    flash(`Downloading ${ARCO_FONT.family} (about ${ARCO_FONT.megabytes} MB) from ${ARCO_FONT.home}…`)
    void installFont()
      .then(
        () => {
          setIconStyle("nerd")
          setFont(fontStatus())
          flash(
            font().terminal
              ? `${ARCO_FONT.family} is installed, and arco draws Nerd Font icons. U makes it ${font().terminal}'s font.`
              : `${ARCO_FONT.family} is installed, and arco draws Nerd Font icons. ${fontHowTo()}`,
          )
        },
        (e: any) => flash(`font: ${e?.message ?? e}`, true),
      )
      .finally(() => setFontBusy(false))
  }
  const useFont = () => {
    const f = font()
    if (!f.installed) return flash(`${ARCO_FONT.family} isn't installed yet: F gets it.`, true)
    if (!f.terminal) return flash(fontHowTo())
    if (f.inUse) return flash(`${f.terminal} uses ${ARCO_FONT.family} already.`)
    if (!useArmed) {
      useArmed = true
      setTimeout(() => (useArmed = false), 4000)
      return flash(`U again makes ${ARCO_FONT.family} ${f.terminal}'s font (its settings are kept in a copy first).`)
    }
    useArmed = false
    try {
      const r = useFontInWindowsTerminal()
      setFont(fontStatus())
      flash(`${f.terminal} now uses ${ARCO_FONT.family}${r.before ? ` (it used ${r.before})` : ""}.`)
    } catch (e: any) {
      flash(`font: ${e?.message ?? e}`, true)
    }
  }
  const fontLine = () => {
    const f = font()
    if (fontBusy()) return { text: "downloading…", fg: C.cyan }
    if (!f.installed)
      return { text: `not installed · F gets it (about ${ARCO_FONT.megabytes} MB, for you only)`, fg: C.yellow }
    if (f.inUse) return { text: `installed · ${f.terminal} uses it`, fg: C.green }
    if (f.terminal)
      return { text: `installed · ${f.terminal} uses ${f.terminalFace ?? "its default"} · U switches it`, fg: C.text }
    return { text: `installed · ${fontHowTo()}`, fg: C.text }
  }

  const toggleIcons = () => {
    const next = iconStyle() === "nerd" ? "plain" : "nerd"
    try {
      setIconStyle(next)
    } catch (e: any) {
      return flash(`icons: ${e?.message ?? e}`, true)
    }
    flash(
      next === "nerd"
        ? "Nerd Font icons: if you see boxes, your terminal's font has none; i switches back"
        : "Plain symbols",
    )
  }
  /** a click on a profile's row: a cell selects it, the selected cell opens its choices; the name selects the row. */
  const rowMouse = (i: number) => (e: MouseEvent) => {
    const at = e.x - (e.currentTarget?.screenX ?? 0) - 3
    let edge = NAME_W
    let c: Col | null = null
    for (const [k, w] of [
      ["agent", AGENT_W],
      ["account", ACCOUNT_W],
      ["model", MODEL_W],
      ["effort", EFFORT_W],
    ] as [Col, number][]) {
      if (at >= edge && at < edge + w) c = k
      edge += w
    }
    if (c && row() === i && col() === c) return openPicker()
    setRow(i)
    if (c) setCol(c)
  }

  const flash = (text: string, error = false) => {
    setToast({ text, error })
    setTimeout(() => setToast((x) => (x?.text === text ? null : x)), 4500)
  }
  const id = (): ProfileId => PROFILE_IDS[row()]!
  const prof = (pid: ProfileId = id()) => settings().profiles[pid]
  /** the agent a profile's model and effort are for; "auto" when review picks one per review. */
  const agentOf = (pid: ProfileId = id()): AgentKind | "auto" =>
    prof(pid).agent ?? (pid === "review" ? "auto" : fallback)
  const loadModels = (agent: AgentKind | "auto") => {
    if (agent !== "auto" && !models[agent]) void listModels(agent).then((m) => setModels(agent, m))
  }
  // the models of every agent in use, so the table and pickers can show what each takes.
  for (const pid of PROFILE_IDS) loadModels(agentOf(pid))

  const save = async (patch: {
    agent?: string | null
    account?: string | null
    model?: string | null
    effort?: string | null
  }) => {
    try {
      setSettings(await updateProfile(id(), patch))
      loadModels(agentOf())
      flash(`${PROFILE_LABELS[id()]}: saved`)
    } catch (e: any) {
      flash(e?.message ?? String(e), true)
    }
  }

  const effortsFor = (pid: ProfileId): string[] | null => {
    const agent = agentOf(pid)
    if (agent === "auto" || !EFFORT_AGENTS.includes(agent)) return null
    const m = models[agent]
    const own = m?.models.find((x) => x.id === prof(pid).model)?.efforts
    // a model whose name carries its effort (Antigravity's gemini-…-low) takes none on top.
    if (own && !own.length) return null
    return own ?? m?.efforts ?? []
  }

  const choicesFor = (c: Col): Choice[] | string => {
    const pid = id()
    const agent = agentOf(pid)
    if (c === "agent") {
      // the arco agent needs an agent that takes arco's tools.
      const kinds =
        pid === "agent"
          ? AGENT_KINDS.filter((k) => k !== "shell" && k !== "fx")
          : pid === "review"
            ? AGENT_KINDS.filter((k) => k !== "shell")
            : AGENT_KINDS
      const first: Choice =
        pid === "review"
          ? { value: "auto", label: "auto", hint: "a different provider than the author" }
          : { value: null, label: "default", hint: `your default agent (${fallback})` }
      return [first, ...kinds.map((k) => ({ value: k, label: k }))]
    }
    if (agent === "auto")
      return "Review picks its agent per review with auto; choose an agent first to set an account, model or effort."
    if (c === "account") {
      if (agent === "shell") return "A shell has no account."
      const mine = accounts().filter((a) => a.provider === agent)
      if (!accounts().length) return "Finding accounts…"
      const def = mine.find((a) => a.isDefault)
      return [
        { value: null, label: "default", hint: `${agent}'s default account${def ? ` (${def.label})` : ""}` },
        ...mine.map((a) => ({ value: a.label, label: a.label, hint: whoIs(a.status).text })),
        ...(mine.length > 1
          ? [{ value: "auto", label: "auto", hint: "the least busy account when the agent starts" }]
          : []),
        { value: "\u0000accounts", label: "add an account…", hint: "in the Accounts tab (2)" },
      ]
    }
    if (c === "model") {
      if (agent === "shell") return "A shell has no model."
      const m = models[agent]
      if (!m) return "Finding models…"
      return [
        { value: null, label: "default", hint: `${agent}'s own default` },
        ...m.models.map((x) => ({ value: x.id, label: x.id, hint: x.label !== x.id ? x.label : undefined })),
        { value: "\u0000type", label: "type a model…", hint: m.source },
      ]
    }
    const levels = effortsFor(pid)
    if (levels === null) {
      if (agent === "opencode") return "OpenCode takes effort in the model: provider/model#variant."
      if (EFFORT_AGENTS.includes(agent)) return `${prof(pid).model} sets its own effort (it's in the name).`
      return `arco can't set effort for ${agent}.`
    }
    return [
      { value: null, label: "default", hint: `${agent}'s own default` },
      ...levels.map((l) => ({ value: l, label: l })),
    ]
  }

  const openPicker = () => {
    const choices = choicesFor(col())
    if (typeof choices === "string") return flash(choices)
    const cur = col() === "agent" ? (prof().agent ?? (id() === "review" ? "auto" : null)) : prof()[col()]
    setPicker({
      col: col(),
      choices,
      sel: Math.max(
        0,
        choices.findIndex((c) => c.value === cur),
      ),
    })
  }
  const pick = (c: Choice) => {
    const p = picker()!
    setPicker(null)
    if (c.value === "\u0000type") return setTyping(prof().model ?? "")
    if (c.value === "\u0000accounts") return props.onTab("accounts")
    void save({ [p.col]: c.value ?? "default" })
  }

  useKeyboard((key: KeyEvent) => {
    if (props.tab !== "settings") return
    if (editingContinue()) return
    if (typing() !== null) {
      if (key.name === "return") {
        const v = typing()!.trim()
        setTyping(null)
        void save({ model: v || "default" })
      } else if (key.name === "escape") setTyping(null)
      else return // typing goes to the input
      key.stopPropagation()
      key.preventDefault()
      return
    }
    key.stopPropagation()
    key.preventDefault()
    if (key.ctrl && key.name === "c") return props.onQuit()
    const p = picker()
    if (p) {
      if (key.name === "up" || key.name === "k") setPicker({ ...p, sel: Math.max(0, p.sel - 1) })
      else if (key.name === "down" || key.name === "j")
        setPicker({ ...p, sel: Math.min(p.choices.length - 1, p.sel + 1) })
      else if (key.name === "return" || key.name === "space") pick(p.choices[p.sel]!)
      else if (key.name === "escape") setPicker(null)
      return
    }
    if (tabKey(key, props.tab, props.onTab)) return
    // F gets arco's font, U makes it the terminal's (f and u switch notifications and resuming).
    if (key.shift && key.name === "f") return getFont()
    if (key.shift && key.name === "u") return useFont()
    switch (key.name) {
      case "up":
      case "k":
        return setRow((r) => Math.max(0, r - 1))
      case "down":
      case "j":
        return setRow((r) => Math.min(PROFILE_IDS.length - 1, r + 1))
      case "left":
      case "h":
        return setCol((c) => COLS[Math.max(0, COLS.indexOf(c) - 1)]!)
      case "right":
      case "l":
        return setCol((c) => COLS[Math.min(COLS.length - 1, COLS.indexOf(c) + 1)]!)
      case "return":
      case "space":
        return openPicker()
      case "x":
      case "backspace":
      case "delete":
        return void save({ [col()]: "default" })
      case "d":
        if (id() === "review" || id() === "agent")
          return flash(`${PROFILE_LABELS[id()]} isn't a task type; d sets the type new agents start as.`)
        setSettings(setDefaultType(id() as Exclude<ProfileId, "review" | "agent">))
        return flash(`New agents start as ${PROFILE_LABELS[id()]}`)
      case "w":
        // W: the accounts a session at its limit goes on with.
        if (key.shift) return setEditingContinue(true)
        return toggleDefault("autoContinue")
      case "c":
      case "u":
      case "n":
      case "p":
        return toggleDefault(PREF_KEYS[key.name]!)
      case "o":
      case "b":
      case "f":
        return toggleNotify(NOTIFY_KEYS[key.name])
      case "a":
        return toggleAwake()
      case "i":
        return toggleIcons()
      case "pageup":
      case "pagedown":
        return scroll?.scrollBy((key.name === "pageup" ? -1 : 1) * Math.max(3, dims().height - 6))
      case "escape":
        return props.onBack()
      case "q":
        return props.onQuit()
    }
  })

  // ---- render

  const NAME_W = 22
  const AGENT_W = 13
  const ACCOUNT_W = 12
  const MODEL_W = 22
  const EFFORT_W = 10
  const cellText = (pid: ProfileId, c: Col): { text: string; fg: string } => {
    const p = prof(pid)
    const agent = agentOf(pid)
    if (c === "agent") {
      if (p.agent === null) return { text: pid === "review" ? "auto" : `default`, fg: C.dim }
      return { text: p.agent, fg: AGENT_COLOR[p.agent] ?? C.text }
    }
    if (
      agent === "auto" ||
      ((c === "model" || c === "account") && agent === "shell") ||
      (c === "effort" && effortsFor(pid) === null)
    )
      return { text: "–", fg: C.faint }
    const v = p[c]
    return v ? { text: v, fg: C.text } : { text: "default", fg: C.dim }
  }
  const hintFor = (pid: ProfileId) =>
    pid === "review"
      ? "the agent that reviews another's work"
      : pid === "agent"
        ? "the arco agent chat (6): it runs arco for you"
        : (TASK_TYPES.find((t) => t.id === pid)?.hint ?? "")
  const Row = (p: { pid: ProfileId; i: number }) => {
    const selected = () => row() === p.i
    const cell = (c: Col, w: number) => {
      const t = cellText(p.pid, c)
      const on = () => selected() && col() === c
      return (
        <span
          style={{ fg: on() ? C.bg : t.fg, bg: on() ? C.accent : undefined }}
        >{` ${t.text.slice(0, w - 2).padEnd(w - 2)} `}</span>
      )
    }
    const label = () => `${PROFILE_LABELS[p.pid]}${p.pid === settings().defaultType ? " ·default" : ""}`
    return (
      <box backgroundColor={selected() ? C.selection : undefined} paddingLeft={1} {...onClick(rowMouse(p.i))}>
        <text>
          <span style={{ fg: selected() ? C.accent : C.faint }}>{selected() ? "› " : "  "}</span>
          <span style={{ fg: C.text }}>{label().slice(0, NAME_W).padEnd(NAME_W)}</span>
          {cell("agent", AGENT_W)}
          {cell("account", ACCOUNT_W)}
          {cell("model", MODEL_W)}
          {cell("effort", EFFORT_W)}
          <span style={{ fg: C.faint }}>
            {"  " +
              hintFor(p.pid).slice(
                0,
                Math.max(0, width() - CARD_CHROME - NAME_W - AGENT_W - ACCOUNT_W - MODEL_W - EFFORT_W - 8),
              )}
          </span>
        </text>
      </box>
    )
  }

  const pickerRows = createMemo(() => {
    const p = picker()
    if (!p) return []
    const room = Math.max(3, dims().height - PROFILE_IDS.length - 12)
    const start = Math.max(0, Math.min(p.sel - Math.floor(room / 2), p.choices.length - room))
    return p.choices.slice(start, start + room).map((c, k) => ({ c, i: start + k }))
  })

  const hints = () =>
    typing() !== null
      ? "⏎ save  esc cancel"
      : picker()
        ? "↑↓ choose  ⏎ pick  esc cancel"
        : `↑↓ type  ←→ agent/account/model/effort  ⏎ change  x default  d new agents start as this type  c u n p sessions  w W at the limit  o b f a notify/power  i icons  PgUp PgDn scroll  ${TAB_KEYS}  esc back  q quit`

  return (
    <box flexDirection="column" width="100%" height="100%" backgroundColor={C.bg}>
      <HomeHeader onTab={props.onTab} tab="settings" right={shortPath(paths.config, 60)} />
      <scrollbox ref={(r: ScrollBoxRenderable) => (scroll = r)} flexGrow={1}>
        <box flexDirection="column" alignItems="center" paddingTop={1} paddingBottom={1}>
          <box flexDirection="column" width={width()}>
            <Card
              title="Profiles · the agent, account, model and effort for each type of task"
              icon="settings"
              width={width()}
            >
              <text>
                <span style={{ fg: C.faint }}>{" TASK TYPE".padEnd(NAME_W + 3)}</span>
                <span style={{ fg: C.faint }}>{" AGENT".padEnd(AGENT_W)}</span>
                <span style={{ fg: C.faint }}>{" ACCOUNT".padEnd(ACCOUNT_W)}</span>
                <span style={{ fg: C.faint }}>{" MODEL".padEnd(MODEL_W)}</span>
                <span style={{ fg: C.faint }}>{" EFFORT".padEnd(EFFORT_W)}</span>
              </text>
              <For each={PROFILE_IDS}>
                {(pid, i) => (
                  <>
                    <Show when={pid === "review"}>
                      <text> </text>
                    </Show>
                    <Row pid={pid} i={i()} />
                  </>
                )}
              </For>
            </Card>
            <text fg={C.dim}>
              {` · New agents start as ${PROFILE_LABELS[settings().defaultType]}; the new-agent form fills in its agent, account, model and effort, and each stays changeable.`.slice(
                0,
                width(),
              )}
            </text>
            <text fg={C.faint}>
              {` · "default" is the agent's own choice. A profile's account, model and effort only apply to the agent they were set for.`.slice(
                0,
                width(),
              )}
            </text>

            <Show when={picker()}>
              <Card
                title={`${PROFILE_LABELS[id()]} · ${picker()!.col}`}
                hint="↑↓ choose  ⏎ pick  esc cancel"
                width={width()}
                accent
              >
                <For each={pickerRows()}>
                  {({ c, i }) => (
                    <box
                      backgroundColor={i === picker()!.sel ? C.selection : undefined}
                      paddingLeft={1}
                      {...click(() => pick(c))}
                    >
                      <text>
                        <span style={{ fg: i === picker()!.sel ? C.accent : C.faint }}>
                          {i === picker()!.sel ? "› " : "  "}
                        </span>
                        <span style={{ fg: c.value === "\u0000type" ? C.accent : C.text }}>{c.label.padEnd(26)}</span>
                        <span style={{ fg: C.faint }}>{c.hint ?? ""}</span>
                      </text>
                    </box>
                  )}
                </For>
              </Card>
            </Show>

            <Show when={typing() !== null}>
              <Card
                title={`Model for ${PROFILE_LABELS[id()]} (${agentOf()})`}
                hint="⏎ save  esc cancel"
                width={width()}
                accent
              >
                <input
                  focused
                  value={typing()!}
                  onInput={(v: string) => setTyping(v)}
                  backgroundColor={C.panel}
                  textColor={C.text}
                />
              </Card>
            </Show>

            <box height={1} />
            <Card
              title="Sessions · what every session does, unless set for it (e in the dashboard)"
              icon="sessions"
              hint="c u n p switch"
              width={width()}
            >
              <For each={SESSION_PREFS.filter((k) => k !== "autoContinue")}>
                {(k) => (
                  <text wrapMode="none" {...click(() => toggleDefault(k))}>
                    <span style={{ fg: C.dim }}>{`${PREF_KEY_OF[k]}  ${PREF_TEXT[k].name}`.padEnd(NAME_W + 12)}</span>
                    <For each={[true, false]}>
                      {(o) => (
                        <span
                          style={{
                            fg: defaults()[k] === o ? C.bg : C.text,
                            bg: defaults()[k] === o ? C.accent : undefined,
                          }}
                        >
                          {o ? " on " : " off "}
                        </span>
                      )}
                    </For>
                    <span style={{ fg: C.faint }}>
                      {`  ${PREF_TEXT[k].hint}`.slice(0, Math.max(0, width() - NAME_W - 26))}
                    </span>
                  </text>
                )}
              </For>
            </Card>

            <box height={1} />
            <ContinueCard
              client={props.client}
              width={width()}
              accounts={accounts}
              models={models}
              loadModels={(a) => loadModels(a)}
              on={() => defaults().autoContinue}
              onToggle={() => toggleDefault("autoContinue")}
              editing={editingContinue}
              setEditing={setEditingContinue}
              flash={flash}
            />

            <box height={1} />
            <Card title="Notifications and power" icon="alert" hint="o b f a switch" width={width()}>
              <For
                each={[
                  {
                    key: "o",
                    name: "desktop notification",
                    on: () => notify().desktop,
                    hint: "when an agent needs you: approval, input, a failure, its usage limit",
                  },
                  {
                    key: "b",
                    name: "the dashboard's bell",
                    on: () => notify().bell,
                    hint: "rings in the terminal the dashboard runs in",
                  },
                  {
                    key: "f",
                    name: "when a turn finishes too",
                    on: () => notify().finished,
                    hint: "not only when it needs you",
                  },
                  {
                    key: "a",
                    name: "keep the computer awake",
                    on: () => power().keepAwake,
                    hint: "while any agent works; the screen may still turn off",
                  },
                ]}
              >
                {(r) => (
                  <text
                    wrapMode="none"
                    {...click(() =>
                      r.key === "a" ? toggleAwake() : toggleNotify(NOTIFY_KEYS[r.key as "o" | "b" | "f"]),
                    )}
                  >
                    <span style={{ fg: C.dim }}>{`${r.key}  ${r.name}`.padEnd(NAME_W + 12)}</span>
                    <For each={[true, false]}>
                      {(o) => (
                        <span style={{ fg: r.on() === o ? C.bg : C.text, bg: r.on() === o ? C.accent : undefined }}>
                          {o ? " on " : " off "}
                        </span>
                      )}
                    </For>
                    <span style={{ fg: C.faint }}>{`  ${r.hint}`.slice(0, Math.max(0, width() - NAME_W - 26))}</span>
                  </text>
                )}
              </For>
              <text wrapMode="none" fg={C.faint}>
                {(notify().ntfy
                  ? `   phone: ntfy ${notify().ntfy}`
                  : "   phone: not set. arco settings notify --ntfy https://ntfy.sh/<your topic>  (then --test)"
                ).slice(0, width() - 4)}
              </text>
            </Card>

            <box height={1} />
            <Card title="Display" icon="views" hint="i icons  F get the font  U use it" width={width()}>
              <text wrapMode="none" {...click(toggleIcons)}>
                <span style={{ fg: C.dim }}>{"icons".padEnd(NAME_W + 2)}</span>
                <For each={["plain", "nerd"] as const}>
                  {(o) => (
                    <span
                      style={{ fg: iconStyle() === o ? C.bg : C.text, bg: iconStyle() === o ? C.accent : undefined }}
                    >
                      {o === "plain" ? " plain symbols " : " Nerd Font icons "}
                    </span>
                  )}
                </For>
                <span style={{ fg: C.faint }}>{"  Nerd Font icons need a Nerd Font as the terminal's font"}</span>
              </text>
              <text wrapMode="none" {...click(() => (font().installed ? useFont() : getFont()))}>
                <span style={{ fg: C.dim }}>{"font".padEnd(NAME_W + 2)}</span>
                <span style={{ fg: C.text }}>{` ${ARCO_FONT.family}  `}</span>
                <span style={{ fg: fontLine().fg }}>
                  {fontLine().text.slice(0, Math.max(0, width() - NAME_W - 24))}
                </span>
              </text>
              <text wrapMode="none" fg={C.faint}>
                {`${"".padEnd(NAME_W + 3)}arco's font: by Anomaly, on Iosevka; ${ARCO_FONT.license} (${ARCO_FONT.home})`.slice(
                  0,
                  width() - 4,
                )}
              </text>
              <text wrapMode="none">
                <span style={{ fg: C.dim }}>{"looks like".padEnd(NAME_W + 2)}</span>
                <span style={{ fg: C.green }}>{icon("check") + " "}</span>
                <span style={{ fg: C.red }}>{icon("cross") + " "}</span>
                <span style={{ fg: C.yellow }}>{icon("alert") + " " + icon("waiting") + " "}</span>
                <span
                  style={{ fg: C.accent }}
                >{` ${lead("group")}demo  ${lead("branch")}arco/fix-login  ${fileLead("app.ts")}app.ts`}</span>
                <span style={{ fg: C.purple }}>{`  ${icon("views")}2  ${lead("external")}VS Code`}</span>
              </text>
            </Card>
          </box>
        </box>
      </scrollbox>
      <box height={1} flexDirection="row" backgroundColor={C.panelAlt} paddingLeft={1}>
        <Show
          when={toast()}
          fallback={
            <text fg={C.dim} wrapMode="none">
              {fitHints(hints(), dims().width - 2, typing() !== null || picker() ? 1 : 2)}
            </text>
          }
        >
          <text fg={toast()!.error ? C.red : C.green}>{toast()!.text}</text>
        </Show>
      </box>
    </box>
  )
}
