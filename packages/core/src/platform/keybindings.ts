/**
 * the keys of arco's screens, by name, and the ones the user moved in ~/.arco/keybindings.json:
 *
 *   { "session.merge": "M", "chat.find": "ctrl+g", "dashboard.findSession": ["ctrl+k", "ctrl+p"], "session.remove": null }
 *
 * each name has its default keys; a name given in the file has the keys given there instead (null: none). a screen
 * reads a key through `remap`, which turns a moved key into the default the screen knows, and drops a default that
 * was moved away, so the screens' own code keeps reading the defaults. what's wrong in the file (a name arco doesn't
 * know, a key it can't read, two names on one key) is said, and the rest still applies.
 */
import path from "node:path"
import { existsSync, readFileSync } from "node:fs"
import { paths } from "./paths.ts"

/** where a key applies: the dashboard (not typing into a terminal), writing in a chat, or picking a message in one. */
export type KeyContext = "dashboard" | "chat" | "chat.pick"

export interface KeyCommand {
  id: string
  context: KeyContext
  keys: string[]
  what: string
}

const d = (id: string, keys: string[], what: string): KeyCommand => ({ id, context: "dashboard", keys, what })
const c = (id: string, keys: string[], what: string): KeyCommand => ({ id, context: "chat", keys, what })
const p = (id: string, keys: string[], what: string): KeyCommand => ({ id, context: "chat.pick", keys, what })

export const KEY_COMMANDS: KeyCommand[] = [
  d("dashboard.quit", ["q"], "quit arco"),
  d("dashboard.back", ["escape"], "back to the projects"),
  d("dashboard.down", ["down", "j"], "the next session"),
  d("dashboard.up", ["up", "k"], "the session before"),
  d("dashboard.new", ["n"], "start an agent"),
  d("dashboard.allProjects", ["f"], "every project's sessions, or this one's"),
  d("dashboard.findSession", ["ctrl+k"], "find any session by what it's called"),
  d("dashboard.nextView", ["tab"], "the next view: terminal, diff, activity"),
  d("dashboard.terminalView", ["1"], "the terminal view"),
  d("dashboard.diffView", ["2"], "the diff view"),
  d("dashboard.activityView", ["3"], "the activity view"),
  d("dashboard.conflicts", ["c"], "look for conflicts between sessions now"),
  d("dashboard.clean", ["shift+c"], "remove the worktrees of finished work"),
  d("dashboard.refresh", ["g"], "read the diff or activity again"),
  d("sidebar.narrower", ["<"], "a narrower sidebar"),
  d("sidebar.wider", [">"], "a wider sidebar"),
  d("session.write", ["return", "i"], "type into the session (write to a chat)"),
  d("session.openExternal", ["o"], "open the session in a terminal window of its own"),
  d("session.review", ["r"], "have another agent review its changes"),
  d("session.resume", ["shift+r"], "resume it (at its limit: go on when it resets, or not)"),
  d("session.applyReview", ["a"], "send a finished review to its author"),
  d("session.adopt", ["shift+a"], "continue an agent arco didn't start inside arco"),
  d("session.merge", ["m"], "merge its branch (press twice)"),
  d("session.sync", ["shift+m"], "bring its base branch in"),
  d("session.handoff", ["h"], "hand its task to another agent (press twice)"),
  d("session.switch", ["w"], "another account, model or effort"),
  d("session.settings", ["e"], "its own settings"),
  d("session.done", ["d"], "mark it done, or not"),
  d("session.stop", ["s"], "stop its agent"),
  d("session.snooze", ["z"], "snooze it an hour (or wake it)"),
  d("session.snoozeMorning", ["shift+z"], "snooze it until the morning"),
  d("session.remove", ["x"], "remove it and its worktree (press twice)"),
  d("session.script", ["!"], "run one of the project's scripts in its worktree"),
  d("diff.nextFile", ["]"], "the next file in the diff"),
  d("diff.prevFile", ["["], "the file before in the diff"),
  d("diff.nextTurn", ["}"], "the next turn's changes"),
  d("diff.prevTurn", ["{"], "the turn before's changes"),
  c("chat.steer", ["alt+return"], "send so the turn ends and it goes in now (or waits, with followUp = steer)"),
  c("chat.find", ["ctrl+f"], "find in the chat"),
  c("chat.pick", ["ctrl+up"], "pick a message"),
  c("chat.toggleTools", ["ctrl+t"], "hide or show tool calls and thinking"),
  c("chat.stash", ["ctrl+s"], "put what's written aside (nothing written: bring one back)"),
  c("chat.editQueued", ["ctrl+e"], "write the last queued message again"),
  p("chat.pick.edit", ["e"], "edit your message: the chat goes on from there"),
  p("chat.pick.fork", ["f"], "fork a new chat from a reply"),
  p("chat.pick.takeBack", ["x"], "take a queued message back"),
  p("chat.pick.copy", ["c"], "copy it"),
]

export const keybindingsFile = () => path.join(paths.home, "keybindings.json")

/** a key as a screen gets it (OpenTUI's KeyEvent has these). */
export interface KeyLike {
  name: string
  ctrl: boolean
  shift: boolean
  meta: boolean
  option: boolean
  sequence?: string
  preventDefault(): void
  stopPropagation(): void
}

/** a key as written: a name with modifiers ("ctrl+shift+k", "alt+return", "R"), or one character ("<", "!"). */
export interface KeySpec {
  name: string
  ctrl: boolean
  shift: boolean
  alt: boolean
  /** a character matched as typed (punctuation): "<" is what the key types, whichever key that is. */
  char: boolean
}

const NAMES: Record<string, string> = {
  enter: "return",
  esc: "escape",
  del: "delete",
  pgup: "pageup",
  pgdown: "pagedown",
  arrowup: "up",
  arrowdown: "down",
  arrowleft: "left",
  arrowright: "right",
}

export function parseKey(spec: string): KeySpec | null {
  const s = spec.trim()
  if (!s) return null
  // one character that isn't a letter or digit: what it types.
  if ([...s].length === 1 && !/[a-z0-9]/i.test(s)) return { name: s, ctrl: false, shift: false, alt: false, char: true }
  const parts = s.split("+")
  // "ctrl++" and the like: the last part was the key itself.
  if (s.endsWith("++")) parts.splice(-2, 2, "+")
  const key = parts.pop()
  if (!key) return null
  const out: KeySpec = { name: "", ctrl: false, shift: false, alt: false, char: false }
  for (const m of parts.map((x) => x.toLowerCase())) {
    if (m === "ctrl" || m === "control") out.ctrl = true
    else if (m === "shift") out.shift = true
    else if (m === "alt" || m === "option" || m === "meta") out.alt = true
    else return null
  }
  if ([...key].length === 1 && /[A-Z]/.test(key)) {
    out.shift = true
    out.name = key.toLowerCase()
  } else if ([...key].length === 1 && !/[a-z0-9]/i.test(key)) {
    out.name = key
    out.char = !out.ctrl && !out.alt && !out.shift
  } else out.name = NAMES[key.toLowerCase()] ?? key.toLowerCase()
  return out
}

/** whether a key is the one written. */
export function keyIs(key: KeyLike, spec: KeySpec): boolean {
  if (spec.char) return key.sequence === spec.name || (key.name === spec.name && !key.ctrl && !key.meta && !key.option)
  return (
    key.name === spec.name &&
    Boolean(key.ctrl) === spec.ctrl &&
    Boolean(key.shift) === spec.shift &&
    Boolean(key.meta || key.option) === spec.alt
  )
}

/** the key a screen's code knows: a spec made into a key, which passes stopping on to the one pressed. */
function asKey(spec: KeySpec, pressed: KeyLike): KeyLike {
  return {
    name: spec.name,
    ctrl: spec.ctrl,
    shift: spec.shift,
    meta: spec.alt,
    option: spec.alt,
    sequence: spec.char ? spec.name : spec.name.length === 1 ? (spec.shift ? spec.name.toUpperCase() : spec.name) : "",
    preventDefault: () => pressed.preventDefault(),
    stopPropagation: () => pressed.stopPropagation(),
  }
}

export interface Keymap {
  /** what's wrong in the file, said in a line each. */
  warnings: string[]
  /** each name's keys now, as written. */
  keysOf(id: string): string[]
  /** a key as the screen's code knows it: the default of the name it's bound to; null when it does nothing now. */
  remap<K extends KeyLike>(context: KeyContext, key: K): K | KeyLike | null
}

/** the keymap: the defaults, and what the file moves. */
export function loadKeymap(file = keybindingsFile()): Keymap {
  const warnings: string[] = []
  let given: Record<string, unknown> = {}
  if (existsSync(file)) {
    try {
      const v = JSON.parse(readFileSync(file, "utf8"))
      if (v && typeof v === "object" && !Array.isArray(v)) given = v
      else warnings.push(`${file} isn't a JSON object of names and keys; arco's own keys apply`)
    } catch (e) {
      warnings.push(`${file} isn't valid JSON (${(e as Error).message}); arco's own keys apply`)
    }
  }
  const known = new Map(KEY_COMMANDS.map((k) => [k.id, k]))
  const moved = new Map<string, { specs: KeySpec[]; written: string[] }>()
  for (const [id, v] of Object.entries(given)) {
    const cmd = known.get(id)
    if (!cmd) {
      warnings.push(`keybindings.json: arco has no key named ${id} (arco keys lists them)`)
      continue
    }
    const written = v === null ? [] : Array.isArray(v) ? v : [v]
    if (!written.every((x) => typeof x === "string")) {
      warnings.push(`keybindings.json: ${id} takes a key, a list of keys, or null`)
      continue
    }
    const specs: KeySpec[] = []
    const kept: string[] = []
    for (const w of written as string[]) {
      const sp = parseKey(w)
      if (!sp) warnings.push(`keybindings.json: can't read the key "${w}" for ${id}`)
      // a plain key while writing would be typed, not pressed.
      else if (cmd.context === "chat" && !sp.ctrl && !sp.alt && (sp.char || sp.name.length === 1))
        warnings.push(`keybindings.json: ${id} needs ctrl or alt ("${w}" would be typed into the chat)`)
      else {
        specs.push(sp)
        kept.push(w)
      }
    }
    // keys that can't be used leave the name its own; null (or []) takes them away.
    if (written.length && !specs.length) continue
    moved.set(id, { specs, written: kept })
  }
  const keysOf = (id: string) => moved.get(id)?.written ?? known.get(id)?.keys ?? []
  // each context's keys, in the order they win: what was moved first, then the defaults left.
  const table = new Map<KeyContext, { id: string; spec: KeySpec; to: KeySpec | null }[]>()
  for (const cmd of KEY_COMMANDS) {
    const list = table.get(cmd.context) ?? []
    table.set(cmd.context, list)
    const def = parseKey(cmd.keys[0]!)!
    const m = moved.get(cmd.id)
    if (m) for (const sp of m.specs) list.unshift({ id: cmd.id, spec: sp, to: def })
    else for (const k of cmd.keys) list.push({ id: cmd.id, spec: parseKey(k)!, to: null })
  }
  // two names on one key: the first wins, and it's said.
  for (const [ctx, list] of table) {
    const seen = new Map<string, string>()
    for (const e of list) {
      const k = `${e.spec.char ? "char:" : ""}${e.spec.ctrl ? "ctrl+" : ""}${e.spec.alt ? "alt+" : ""}${e.spec.shift ? "shift+" : ""}${e.spec.name}`
      const was = seen.get(k)
      if (was && was !== e.id)
        warnings.push(
          `keybindings.json: ${k} is ${was}'s ${ctx === "dashboard" ? "on the dashboard" : "in the chat"}, so ${e.id} doesn't get it`,
        )
      else seen.set(k, e.id)
    }
  }
  // defaults moved away: those keys do nothing now (unless another name has them).
  const dropped = new Map<KeyContext, KeySpec[]>()
  for (const cmd of KEY_COMMANDS)
    if (moved.has(cmd.id))
      dropped.set(cmd.context, [...(dropped.get(cmd.context) ?? []), ...cmd.keys.map((k) => parseKey(k)!)])

  return {
    warnings,
    keysOf,
    remap(context, key) {
      if (!moved.size) return key
      const list = table.get(context) ?? []
      const hit = list.find((e) => keyIs(key, e.spec))
      if (hit) return hit.to ? asKey(hit.to, key) : key
      if ((dropped.get(context) ?? []).some((sp) => keyIs(key, sp))) return null
      return key
    },
  }
}

let current: Keymap | null = null
/** the keymap, read once per run. */
export function keymap(): Keymap {
  current ??= loadKeymap()
  return current
}
