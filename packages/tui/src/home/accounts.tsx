/**
 * the Accounts tab: every login arco can run agents with, per provider, who each is signed in as (asked of the agent
 * itself: `claude auth status`, `codex login status`), and how much of each one's plan limits is used and when each
 * window resets: as Claude Code and Codex say when asked (daemon/probes.ts), or as the agents' records last said.
 *
 * Claude Code, Codex and OpenCode take more than one account: each extra one is its own profile
 * folder, signed in with the agent's own login flow, which runs here in a terminal. the default
 * account is the user's normal login. Enter signs in an account that isn't; one that is only says
 * so, and signing it in again (l) or out (o) asks first, since both touch a login in use (Codex
 * even signs the old login out as soon as a new sign-in starts). the other agents sign in on their
 * own and run with the user's normal login.
 *
 * an account can instead run its agent's models through Vercel AI Gateway or OpenRouter (↑↓ when
 * adding one): it takes an API key, typed or pasted here into a field that shows only dots, kept
 * by arco where the system keeps secrets. l gives it a new key, o forgets it.
 *
 * d makes an account the one new agents of its provider
 * get; a task type's profile (Settings) or the new-agent form can pick another, and w on the
 * dashboard moves a running conversation to another account.
 */
import type { KeyEvent } from "@opentui/core"
import { useKeyboard, usePaste, useTerminalDimensions } from "@opentui/solid"
import { createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js"
import {
  ADAPTERS,
  agentVersions,
  GATEWAY_NAMES,
  GATEWAYS,
  logoutArgv,
  paths,
  PROFILE_PROVIDERS,
  PROVIDERS,
  signInAgainNote,
  type AccountProbe,
  type AccountProvider,
  type AccountStatus,
  type ArcoClient,
  type Gateway,
  type SessionInfo,
  type UsageSummary,
} from "@arco/core"
import { ago, AGENT_COLOR, C, shortPath } from "../ui/theme.ts"
import { HomeHeader, TAB_KEYS, tabKey, type HomeTab } from "./tabs.tsx"
import { Card, CARD_CHROME } from "../ui/card.tsx"
import { fitHints, limitRows } from "../ui/meters.ts"
import { whoIs, type AccountRow } from "../ui/accounts.ts"
import { rowClick, wheel } from "../ui/mouse.ts"

const LABEL_W = 14
const WHO_W = 40
/** a limit window's meter, in cells. */
const BAR_W = 10

/** an account's plan limits as last read: when, and from where. */
interface ReadLimits {
  limits: NonNullable<AccountProbe["limits"]>
  at: number
  from: string
}

export function Accounts(props: {
  client: ArcoClient
  tab: HomeTab
  onTab: (t: HomeTab) => void
  /** a sign-in started: open its terminal. */
  onSignIn: (s: SessionInfo) => void
  onBack: () => void
  onQuit: () => void
}) {
  const dims = useTerminalDimensions()
  const width = () => Math.max(60, Math.min(126, dims().width - 4))
  const [accounts, setAccounts] = createSignal<AccountRow[]>([])
  const [limits, setLimits] = createSignal<Map<string, ReadLimits>>(new Map())
  const [probes, setProbes] = createSignal<Record<string, AccountProbe>>({})
  const [loaded, setLoaded] = createSignal(false)
  const [checking, setChecking] = createSignal(false)
  const [sel, setSel] = createSignal(0)
  /** a key that needs pressing again for this account: sign in again, sign out, remove. */
  const [confirm, setConfirm] = createSignal<{ key: "l" | "o" | "x"; id: string } | null>(null)
  const armed = (key: "l" | "o" | "x", id: string) => confirm()?.key === key && confirm()?.id === id
  const [toast, setToast] = createSignal<{ text: string; error?: boolean } | null>(null)
  /** adding an account: which provider, the label being typed, and the gateway it runs through (null: its own sign-in). */
  const [adding, setAdding] = createSignal<{
    provider: AccountProvider
    label: string
    gateway: Gateway | null
  } | null>(null)
  /** giving a gateway account its key: what's been typed or pasted so far (shown only as dots). */
  const [keying, setKeying] = createSignal<{ id: string; gateway: Gateway; key: string } | null>(null)
  const [savingKey, setSavingKey] = createSignal(false)

  const flash = (text: string, error = false) => {
    setToast({ text, error })
    setTimeout(() => setToast((x) => (x?.text === text ? null : x)), 5000)
  }
  const fail = (what: string, e: any) => flash(`${what}: ${e?.message ?? e}${e?.next ? `  (${e.next})` : ""}`, true)

  /** in order: the providers that take several accounts, each one's default first; then the rest. */
  const ordered = createMemo(() => {
    const byProvider = (p: AccountProvider) => {
      const list = accounts().filter((a) => a.provider === p)
      return [...list.filter((a) => a.isDefault), ...list.filter((a) => !a.isDefault)]
    }
    return PROVIDERS.flatMap(byProvider)
  })
  const selected = () => ordered()[Math.min(sel(), Math.max(0, ordered().length - 1))]

  /** each account's limits: what its agent said when asked, or its sessions' records, whichever is newer. */
  const readLimits = (usage: UsageSummary | null, probed: Record<string, AccountProbe>) => {
    const m = new Map<string, ReadLimits>()
    for (const r of usage?.accounts ?? [])
      if (r.limits?.length) m.set(r.key, { limits: r.limits, at: r.limitsAt ?? 0, from: "its sessions' records" })
    for (const [id, p] of Object.entries(probed))
      if (p.limits?.length && p.at >= (m.get(id)?.at ?? 0))
        m.set(id, {
          limits: p.limits,
          at: p.at,
          from: p.source.startsWith("claude") ? "Claude Code" : p.source.startsWith("codex") ? "Codex" : "Antigravity",
        })
    return m
  }
  let lastUsage: UsageSummary | null = null
  /** what the agents say when asked; `refresh` asks them now and waits for them (a few seconds). */
  const loadProbes = async (refresh = false) => {
    const p = (await props.client.request("account.probes", { refresh }).catch(() => null)) as Record<
      string,
      AccountProbe
    > | null
    if (!p) return
    setProbes(p)
    setLimits(readLimits(lastUsage, p))
  }
  const load = async (refresh = false) => {
    // the list at once, then who each is signed in as (the agents take a moment to answer).
    try {
      const plain: AccountRow[] = await props.client.request("account.list")
      if (!accounts().length) setAccounts(plain)
      setLoaded(true)
      setChecking(true)
      const [full, usage] = await Promise.all([
        props.client.request("account.list", { status: true, refresh }) as Promise<AccountRow[]>,
        props.client.request("usage.summary", {}).catch(() => null) as Promise<UsageSummary | null>,
        loadProbes(refresh),
      ])
      setAccounts(full)
      lastUsage = usage
      setLimits(readLimits(usage, probes()))
    } catch (e) {
      fail("accounts", e)
    } finally {
      setChecking(false)
    }
  }
  onMount(() => {
    void load()
    // the agents asked in the background as the tab opened have answered by now.
    const again = setTimeout(() => void loadProbes(), 6000)
    onCleanup(() => clearTimeout(again))
  })
  // agents with a newer release, said under their accounts (asked once per visit: it reads the registry).
  const [versions, setVersions] = createSignal<Awaited<ReturnType<typeof agentVersions>>>([])
  onMount(() => void agentVersions().then(setVersions, () => {}))
  const timer = setInterval(() => void load(), 60_000)
  onCleanup(() => clearInterval(timer))

  /** start a sign-in (or open the one in progress) and show its terminal. */
  const signIn = async (id: string, force = false) => {
    try {
      const s: SessionInfo = await props.client.request("account.login", { id, cwd: paths.home, force })
      props.onSignIn(s)
    } catch (e) {
      fail("sign in", e)
    }
  }

  const signOut = async (a: AccountRow) => {
    flash(`Signing ${a.id} out…`)
    try {
      const r: { session: SessionInfo | null; status: AccountStatus | null } = await props.client.request(
        "account.logout",
        { id: a.id, cwd: paths.home },
      )
      if (r.session) return props.onSignIn(r.session)
      flash(a.gateway ? `Forgot ${a.id}'s key` : `Signed ${a.id} out`)
      void load()
    } catch (e) {
      fail("sign out", e)
    }
  }

  /** "as you@x.com · team", or nothing when the agent didn't say. */
  const as = (a: AccountRow) => (a.status?.signedIn ? ` as ${whoIs(a.status).text}` : "")

  const add = async () => {
    const a = adding()!
    // a gateway account is named after its gateway unless named otherwise.
    const label = a.label.trim() || a.gateway || ""
    if (!label) return flash("Type a name for the account, e.g. work or personal.", true)
    try {
      const made = await props.client.request("account.add", {
        provider: a.provider,
        label,
        gateway: a.gateway,
      })
      setAdding(null)
      await load()
      const i = ordered().findIndex((x) => x.id === made.id)
      if (i >= 0) setSel(i)
      // a new profile has no login yet: sign it in (or give it its key) straight away.
      if (made.gateway) setKeying({ id: made.id, gateway: made.gateway, key: "" })
      else await signIn(made.id)
    } catch (e) {
      fail("add", e)
    }
  }

  /** send the typed key: the gateway is asked about it first, and one it refuses isn't kept. */
  const saveKey = async () => {
    const k = keying()!
    if (!k.key.trim()) return flash("Paste or type the key first.", true)
    setSavingKey(true)
    try {
      const r: { store: string; status: AccountStatus } = await props.client.request("account.setKey", {
        id: k.id,
        key: k.key,
      })
      setKeying(null)
      const where = r.store === "keychain" ? "in the system's credential store" : "in its profile folder"
      flash(
        `${k.id}: key kept ${where}${r.status.plan ? ` · ${r.status.plan}` : r.status.signedIn === null ? ` (${r.status.source})` : ""}`,
      )
      void load()
    } catch (e) {
      fail("key", e)
    } finally {
      setSavingKey(false)
    }
  }

  usePaste((e) => {
    if (props.tab !== "accounts" || !keying()) return
    const text = new TextDecoder().decode(e.bytes).replace(/\s+/g, "")
    setKeying((k) => (k ? { ...k, key: k.key + text } : k))
    e.preventDefault()
  })

  useKeyboard((key: KeyEvent) => {
    if (props.tab !== "accounts") return
    const k = keying()
    if (k) {
      key.stopPropagation()
      key.preventDefault()
      if (savingKey()) return
      if (key.name === "return") return void saveKey()
      if (key.name === "escape") return setKeying(null)
      if (key.name === "backspace") return setKeying({ ...k, key: k.key.slice(0, -1) })
      if (key.ctrl && key.name === "u") return setKeying({ ...k, key: "" })
      if (key.ctrl || key.meta) return
      const ch = key.sequence ?? ""
      if (ch.length === 1 && ch > " ") setKeying({ ...k, key: k.key + ch })
      return
    }
    const a = adding()
    if (a) {
      if (key.name === "return") void add()
      else if (key.name === "escape") setAdding(null)
      else if (key.name === "left" || key.name === "right") {
        const list = PROFILE_PROVIDERS
        const i = list.indexOf(a.provider)
        setAdding({ ...a, provider: list[(i + (key.name === "left" ? -1 : 1) + list.length) % list.length]! })
      } else if (key.name === "up" || key.name === "down") {
        const via: (Gateway | null)[] = [null, ...GATEWAY_NAMES]
        const i = via.indexOf(a.gateway)
        setAdding({ ...a, gateway: via[(i + (key.name === "up" ? -1 : 1) + via.length) % via.length]! })
      } else return // the label goes to the input
      key.stopPropagation()
      key.preventDefault()
      return
    }
    key.stopPropagation()
    key.preventDefault()
    if (key.ctrl && key.name === "c") return props.onQuit()
    if (tabKey(key, props.tab, props.onTab)) return
    const s = selected()
    const label = s ? ADAPTERS[s.provider].label : ""
    if (!(s && confirm()?.id === s.id && confirm()?.key === key.name)) setConfirm(null)
    switch (key.name) {
      case "up":
      case "k":
        return setSel((i) => Math.max(0, i - 1))
      case "down":
      case "j":
        return setSel((i) => Math.min(ordered().length - 1, i + 1))
      case "a": {
        const provider = s && PROFILE_PROVIDERS.includes(s.provider) ? s.provider : "claude"
        return setAdding({ provider, label: "", gateway: null })
      }
      case "return":
        if (!s) return
        if (s.gateway) {
          if (s.status?.signedIn)
            return flash(`${s.id} has a key that works${as(s)}. l gives it a new one, o forgets it.`)
          return setKeying({ id: s.id, gateway: s.gateway, key: "" })
        }
        // a sign-in in progress opens again; a signed-in account is left alone.
        if (s.signingIn) return void signIn(s.id)
        if (!s.status) return flash(`Still asking ${label} who ${s.id} is signed in as…`)
        if (s.status.signedIn) return flash(`${s.id} is signed in${as(s)}. l signs in again, o signs out.`)
        return void signIn(s.id)
      case "l":
        if (!s) return
        // a new key replaces the old one only once the gateway takes it.
        if (s.gateway) return setKeying({ id: s.id, gateway: s.gateway, key: "" })
        if (s.signingIn || !s.status?.signedIn) return void signIn(s.id)
        if (!armed("l", s.id)) {
          setConfirm({ key: "l", id: s.id })
          return flash(`${s.id} is signed in${as(s)}. ${signInAgainNote(s.provider)} Press l again to sign in anew.`)
        }
        setConfirm(null)
        return void signIn(s.id, true)
      case "o": {
        if (!s) return
        const cmd = s.gateway ? true : logoutArgv(s.provider)
        if (!cmd) return flash(`${label} signs in and out on its own; arco can't sign it out.`, true)
        if (s.signingIn) return flash(`A sign-in for ${s.id} is still running: ⏎ opens it.`, true)
        if (s.status?.signedIn === false) return flash(`${s.id} isn't signed in.`)
        if (!armed("o", s.id)) {
          setConfirm({ key: "o", id: s.id })
          if (s.gateway)
            return flash(`Press o again to forget ${s.id}'s key (it stays valid at ${GATEWAYS[s.gateway].label}).`)
          return flash(
            s.profileDir === null
              ? `Press o again to sign out your normal ${label} login${as(s)}: ${label} outside arco signs out too.`
              : `Press o again to sign ${s.id} out${as(s)}.`,
          )
        }
        setConfirm(null)
        return void signOut(s)
      }
      case "d":
        if (!s) return
        if (s.isDefault) return flash(`${s.id} is already what new ${ADAPTERS[s.provider].label} agents get.`)
        return void props.client.request("account.default", { id: s.id }).then(
          () => {
            flash(`New ${ADAPTERS[s.provider].label} agents get ${s.id}, unless a task type's profile says otherwise`)
            void load()
          },
          (e: any) => fail("default", e),
        )
      case "x":
        if (!s) return
        if (s.profileDir === null)
          return flash(`${s.id} is your normal ${ADAPTERS[s.provider].label} login; arco can't remove it.`, true)
        if (!armed("x", s.id)) {
          setConfirm({ key: "x", id: s.id })
          return flash(`Press x again to remove ${s.id}. Its profile folder stays: ${shortPath(s.profileDir, 50)}`)
        }
        setConfirm(null)
        return void props.client.request("account.remove", { id: s.id }).then(
          () => {
            flash(`Removed ${s.id}; its folder is still there`)
            void load()
          },
          (e: any) => fail("remove", e),
        )
      case "r":
        flash("Asking each agent who it's signed in as…")
        return void load(true)
      case "escape":
        return props.onBack()
      case "q":
        return props.onQuit()
    }
  })

  // ---- render

  const Row = (p: { a: AccountRow; i: number }) => {
    const on = () => sel() === p.i
    const probe = () => probes()[p.a.id]
    // the email and plan the agent said when asked, where its sign-in status didn't.
    const who = () =>
      whoIs(
        p.a.status && probe()
          ? {
              ...p.a.status,
              email: p.a.status.email ?? probe()!.email,
              plan: p.a.status.plan ?? probe()!.plan,
              org: p.a.status.org ?? probe()!.org,
            }
          : p.a.status,
      )
    const color = () =>
      !p.a.status ? C.faint : p.a.status.signedIn === true ? C.text : p.a.status.signedIn === false ? C.yellow : C.dim
    const where = () =>
      p.a.gateway
        ? `via ${GATEWAYS[p.a.gateway].label}`
        : p.a.profileDir
          ? shortPath(p.a.profileDir, 40)
          : "your normal login"
    const lim = () => limits().get(p.a.id)
    return (
      <box
        backgroundColor={on() ? C.selection : undefined}
        paddingLeft={1}
        flexDirection="column"
        {...rowClick(on, () => setSel(p.i))}
      >
        <text wrapMode="none">
          <span style={{ fg: on() ? C.accent : C.faint }}>{on() ? "› " : "  "}</span>
          <span style={{ fg: p.a.isDefault ? C.yellow : C.faint }}>{p.a.isDefault ? "★ " : "  "}</span>
          <span style={{ fg: AGENT_COLOR[p.a.provider] ?? C.text }}>
            {p.a.label.slice(0, LABEL_W - 1).padEnd(LABEL_W)}
          </span>
          <span style={{ fg: color() }}>
            {who()
              .text.slice(0, WHO_W - 1)
              .padEnd(WHO_W)}
          </span>
          <Show when={!p.a.signingIn} fallback={<span style={{ fg: C.accent }}>{"signing in…".padEnd(13)}</span>}>
            <span style={{ fg: p.a.running ? C.cyan : C.faint }}>
              {(p.a.running ? `${p.a.running} running` : "idle").padEnd(13)}
            </span>
          </Show>
          <span style={{ fg: C.faint }}>{where()}</span>
        </text>
        <Show when={lim()}>
          {(l) => (
            <text wrapMode="none">
              <span>{"      "}</span>
              <For each={limitRows(l().limits, BAR_W)}>
                {(w) => (
                  <>
                    <span style={{ fg: C.dim }}>{`${w.name} `}</span>
                    <Show when={w.bar} fallback={<span style={{ fg: C.border }}>{"░".repeat(BAR_W)}</span>}>
                      <span style={{ fg: w.bar!.color }}>{w.bar!.fill}</span>
                      <span style={{ fg: C.border }}>{w.bar!.track}</span>
                    </Show>
                    <span style={{ fg: w.bar ? C.text : C.faint }}>{` ${w.pct.padStart(4)}`}</span>
                    <span style={{ fg: C.faint }}>{`  ${w.until ? `resets ${w.until}` : ""}`.padEnd(22)}</span>
                  </>
                )}
              </For>
            </text>
          )}
        </Show>
        <Show when={on() && (lim() || p.a.status?.method || p.a.status?.org || probe()?.error)}>
          <text wrapMode="none" fg={C.faint}>
            {"      " +
              [
                p.a.status?.method,
                (p.a.status?.org ?? probe()?.org) ? `org ${p.a.status?.org ?? probe()?.org}` : null,
                lim() ? `limits from ${lim()!.from}, ${ago(lim()!.at)} ago` : null,
                probe()?.error && !lim() ? probe()!.error : null,
              ]
                .filter(Boolean)
                .join(" · ")
                .slice(0, width() - CARD_CHROME - 6)}
          </text>
        </Show>
      </box>
    )
  }

  const Section = (p: { provider: AccountProvider }) => {
    const rows = () =>
      ordered()
        .map((a, i) => ({ a, i }))
        .filter((x) => x.a.provider === p.provider)
    const many = PROFILE_PROVIDERS.includes(p.provider)
    const hint = () => (many ? `${rows().length} account${rows().length === 1 ? "" : "s"}` : "one login")
    return (
      <Show when={rows().length}>
        <Card title={ADAPTERS[p.provider].label} icon="accounts" hint={hint()} width={width()}>
          <box
            flexDirection="column"
            onMouseScroll={wheel((d) => setSel((i) => Math.max(0, Math.min(ordered().length - 1, i + d))))}
          >
            <For each={rows()}>{(x) => <Row a={x.a} i={x.i} />}</For>
          </box>
          <Show when={!many}>
            <text fg={C.faint} wrapMode="none">
              {`    ${ADAPTERS[p.provider].label} signs in on its own and has no profile setting, so arco runs it with your normal login.`.slice(
                0,
                width() - CARD_CHROME,
              )}
            </text>
          </Show>
          <Show when={versions().find((v) => v.agent === p.provider && v.outdated)}>
            {(v) => (
              <text fg={C.yellow} wrapMode="none">
                {`    ${ADAPTERS[p.provider].label} ${v().installed} is installed; ${v().latest} is out: ${v().owner === "manual" ? (v().update ?? "update it the way you installed it") : `arco agents update ${p.provider}`}`.slice(
                  0,
                  width() - CARD_CHROME,
                )}
              </text>
            )}
          </Show>
        </Card>
      </Show>
    )
  }

  const hints = () => {
    if (keying())
      return savingKey()
        ? "asking the gateway about the key…"
        : "paste or type the key  ⏎ save  ⌫ delete  ctrl+u clear  esc cancel"
    if (adding())
      return `←→ provider  ↑↓ sign-in or gateway  type a name  ⏎ ${adding()!.gateway ? "add, then its key" : "add and sign in"}  esc cancel`
    const s = selected()
    // the sign-in keys that fit the selected account.
    const signing = !s
      ? null
      : s.gateway
        ? s.status?.signedIn
          ? "l new key  o forget key"
          : "⏎ give its key"
        : s.signingIn
          ? "⏎ open the sign-in"
          : !s.status
            ? null // still asking who it is
            : s.status.signedIn
              ? `l sign in again${logoutArgv(s.provider) ? "  o sign out" : ""}`
              : "⏎ sign in"
    return [
      "↑↓ choose",
      signing,
      "a add an account",
      "d default for new agents",
      "x remove",
      "r ask again",
      TAB_KEYS,
      "esc back",
      "q quit",
    ]
      .filter(Boolean)
      .join("  ")
  }

  return (
    <box flexDirection="column" width="100%" height="100%" backgroundColor={C.bg}>
      <HomeHeader onTab={props.onTab} tab="accounts" right={checking() ? "asking who each account is…" : ""} />
      <box flexGrow={1} flexDirection="column" alignItems="center" paddingTop={1}>
        <box flexDirection="column" width={width()}>
          <Show when={loaded()} fallback={<text fg={C.dim}>Loading accounts…</text>}>
            <For each={PROVIDERS}>{(p) => <Section provider={p} />}</For>
          </Show>
          <text fg={C.faint} wrapMode="none">
            {" · ★ is what new agents get. A task type can pick another in Settings; w on the dashboard switches a running one.".slice(
              0,
              width(),
            )}
          </text>
          <Show when={keying()}>
            <Card
              title={`API key for ${keying()!.id}`}
              icon="accounts"
              hint="⏎ save  esc cancel"
              width={width()}
              accent
            >
              <text wrapMode="none">
                <span style={{ fg: C.dim }}>{"key       "}</span>
                <Show
                  when={keying()!.key}
                  fallback={<span style={{ fg: C.faint }}>paste or type it; it won't show</span>}
                >
                  <span style={{ fg: C.text }}>{"•".repeat(Math.min(24, keying()!.key.length))}</span>
                  <span style={{ fg: C.faint }}>{`  ${keying()!.key.length} characters`}</span>
                </Show>
              </text>
              <text fg={C.faint} wrapMode="none">
                {`Make one at ${GATEWAYS[keying()!.gateway].keysPage}. ${GATEWAYS[keying()!.gateway].label} is asked about it first; arco keeps it where the system keeps secrets.`.slice(
                  0,
                  width() - CARD_CHROME,
                )}
              </text>
            </Card>
          </Show>
          <Show when={adding()}>
            <Card
              title="Add an account"
              icon="add"
              hint={adding()!.gateway ? "⏎ add, then its key  esc cancel" : "⏎ add and sign in  esc cancel"}
              width={width()}
              accent
            >
              <text wrapMode="none">
                <span style={{ fg: C.dim }}>{"provider  "}</span>
                <span style={{ fg: C.accent }}>◂ </span>
                <For each={PROFILE_PROVIDERS}>
                  {(p) => (
                    <span
                      style={{
                        fg: adding()!.provider === p ? C.bg : C.text,
                        bg: adding()!.provider === p ? (AGENT_COLOR[p] ?? C.accent) : undefined,
                      }}
                    >{` ${ADAPTERS[p].label} `}</span>
                  )}
                </For>
                <span style={{ fg: C.accent }}> ▸</span>
              </text>
              <text wrapMode="none">
                <span style={{ fg: C.dim }}>{"runs on   "}</span>
                <span style={{ fg: C.accent }}>▴ </span>
                <For each={[null, ...GATEWAY_NAMES] as (Gateway | null)[]}>
                  {(g) => (
                    <span
                      style={{
                        fg: adding()!.gateway === g ? C.bg : C.text,
                        bg: adding()!.gateway === g ? C.accent : undefined,
                      }}
                    >
                      {` ${g ? GATEWAYS[g].label : "its own sign-in"} `}
                    </span>
                  )}
                </For>
                <span style={{ fg: C.accent }}> ▾</span>
              </text>
              <box flexDirection="row">
                <text fg={C.dim}>{"name      "}</text>
                <input
                  flexGrow={1}
                  focused
                  value={adding()!.label}
                  placeholder={
                    adding()!.gateway
                      ? `${adding()!.gateway} (or another name)`
                      : "work, personal… (letters, digits, - and _)"
                  }
                  onInput={(v: string) => setAdding((x) => (x ? { ...x, label: v } : x))}
                  backgroundColor={C.panel}
                  textColor={C.text}
                />
              </box>
              <text fg={C.faint} wrapMode="none">
                {(adding()!.gateway
                  ? `Its own profile folder (your settings copied in, never your login), on ${GATEWAYS[adding()!.gateway!].label} with the key you give next.`
                  : `It gets its own profile folder (your settings are copied in, never your login), then ${adding()!.provider === "claude" ? "claude auth login" : adding()!.provider === "codex" ? "codex login" : "opencode auth login"} runs to sign it in.`
                ).slice(0, width() - CARD_CHROME)}
              </text>
            </Card>
          </Show>
        </box>
      </box>
      <box height={1} flexDirection="row" backgroundColor={C.panelAlt} paddingLeft={1}>
        <Show
          when={toast()}
          fallback={
            <text fg={C.dim} wrapMode="none">
              {fitHints(hints(), dims().width - 2, adding() ? 1 : 2)}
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
