/**
 * drives the real dashboard inside a PTY against an isolated daemon and prints what a user would see.
 * run: bun packages/cli/test/tui-drive.ts
 */
import path from "node:path"
import os from "node:os"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { Terminal } from "@xterm/headless"
import { lockupRows, REST, SWING_MS } from "../../tui/src/ui/art.ts"
import { installFake } from "./harness.ts"
import { envWithBin } from "./env.ts"

const MAIN = path.resolve(import.meta.dir, "../src/main.ts")
const tmp = mkdtempSync(path.join(os.tmpdir(), "arco-tui-"))
const repo = path.join(tmp, "demo")
// a stand-in Claude Code, found before any real one: the arco agent's chat runs on it.
const fakeBin = path.join(tmp, "bin")
installFake(fakeBin, "claude", "fake-claude.cjs")
// a stand-in npm registry whose latest arco is 9.9.9: the dashboard says it's out, and asks once.
const registry = Bun.serve({
  port: 0,
  fetch: (req) =>
    new URL(req.url).pathname === "/arcocode/latest"
      ? Response.json({ name: "arcocode", version: "9.9.9" })
      : new Response("not found", { status: 404 }),
})
const env: Record<string, string> = {
  ...envWithBin(fakeBin),
  ARCO_FRESH_PATH: "0",
  // arco's font: looked for in a folder of the test's own, and no real terminal's settings.
  ARCO_FONT_DIR: path.join(tmp, "fonts"),
  ARCO_TERMINAL_SETTINGS: "",
  NPM_CONFIG_REGISTRY: `http://127.0.0.1:${registry.port}`,
  // no agent is asked about its account: the fake ones don't speak stream-json.
  ARCO_PROBE: "0",
  // what's copied goes to a file the checks read, not to this machine's clipboard.
  ARCO_CLIPBOARD_FILE: path.join(tmp, "copied.txt"),
  ARCO_HOME: path.join(tmp, "home"),
  ARCO_GEMINI_HOME: path.join(tmp, "gemini"),
  // Grok keeps its login here: the screens show no real account.
  GROK_HOME: path.join(tmp, "grok"),
  ARCO_SOCKET: process.platform === "win32" ? `\\\\.\\pipe\\arco-tui-${process.pid}` : path.join(tmp, "s.sock"),
  ARCO_SELF: JSON.stringify([process.execPath, MAIN]),
  CLAUDE_CONFIG_DIR: path.join(tmp, "claude"),
  CODEX_HOME: path.join(tmp, "codex"),
  XDG_DATA_HOME: path.join(tmp, "xdg"),
  // the Skills tab: no skills of the machine's own.
  ARCO_AGENTS_DIR: path.join(tmp, "agents"),
  XDG_STATE_HOME: "",
}
delete env.ARCO_SESSION_ID
// the dashboard runs in a normal colour terminal...
delete env.NO_COLOR
Object.assign(process.env, env)
// ...but the daemon is started from somewhere that turned colour off; agents must not inherit that.
process.env.NO_COLOR = "1"

// an agent arco did not start, in another repository (as if running in an editor window).
const blog = path.join(tmp, "blog")
mkdirSync(blog, { recursive: true })
// a key moved in keybindings.json: ctrl+p finds a session too.
mkdirSync(env.ARCO_HOME!, { recursive: true })
writeFileSync(
  path.join(env.ARCO_HOME!, "keybindings.json"),
  JSON.stringify({ "dashboard.findSession": ["ctrl+k", "ctrl+p"] }),
)
Bun.spawnSync(["git", "init", "-q", "-b", "main"], { cwd: blog, windowsHide: true })
const tdir = path.join(tmp, "claude", "projects", "blog")
mkdirSync(tdir, { recursive: true })
const base = {
  sessionId: "33333333-3333-4333-8333-333333333333",
  cwd: blog,
  gitBranch: "main",
  entrypoint: "claude-vscode",
}
const lines = [
  {
    ...base,
    type: "user",
    timestamp: new Date().toISOString(),
    message: { role: "user", content: "write the launch post" },
  },
  {
    ...base,
    type: "assistant",
    timestamp: new Date().toISOString(),
    message: {
      id: "m1",
      model: "claude-haiku-5-5",
      stop_reason: "tool_use",
      usage: { input_tokens: 10, output_tokens: 5 },
    },
  },
]
writeFileSync(path.join(tdir, base.sessionId + ".jsonl"), lines.map((x) => JSON.stringify(x) + "\n").join(""))

mkdirSync(repo, { recursive: true })
const git = (...a: string[]) => Bun.spawnSync(["git", ...a], { cwd: repo, windowsHide: true })
git("init", "-q", "-b", "main")
writeFileSync(path.join(repo, "app.ts"), "export const answer = 1\nexport function hello() {\n  return 'hi'\n}\n")
git("add", "-A")
git("-c", "user.email=t@e", "-c", "user.name=t", "commit", "-qm", "init")

const { ArcoClient } = await import("@arco/core")
let c = await ArcoClient.connect({ client: "driver" })
delete process.env.NO_COLOR
const a = await c.request("session.create", { agent: "shell", cwd: repo, worktree: true, title: "refactor hello" })
const b = await c.request("session.create", { agent: "shell", cwd: repo, worktree: true, title: "bump answer" })
writeFileSync(
  path.join(a.worktreePath, "app.ts"),
  // biome-ignore lint/suspicious/noTemplateCurlyInString: the file's own source holds a template string
  "export const answer = 1\nexport function hello(name: string) {\n  return `hi ${name}`\n}\n",
)
writeFileSync(
  path.join(b.worktreePath, "app.ts"),
  "export const answer = 42\nexport function hello() {\n  return 'hello'\n}\n",
)
await c.request("conflicts.scan", {})

const COLS = 150
const ROWS = 36
const screen = new Terminal({ cols: COLS, rows: ROWS, allowProposedApi: true })
// the outer terminal's theme. xterm.js headless has no theme, so it doesn't answer colour queries;
// they are answered here the way a terminal with this theme would.
const OUTER_PALETTE = [
  "2e3436",
  "cc0000",
  "4e9a06",
  "c4a000",
  "3465a4",
  "75507b",
  "06989a",
  "d3d7cf",
  "555753",
  "ef2929",
  "8ae234",
  "fce94f",
  "729fcf",
  "ad7fa8",
  "34e2e2",
  "eeeeec",
]
const OUTER_FG = "d0d0d0"
const OUTER_BG = "101820"
const xspec = (hex: string) =>
  `rgb:${hex.slice(0, 2).repeat(2)}/${hex.slice(2, 4).repeat(2)}/${hex.slice(4, 6).repeat(2)}`
let pendingOut = ""
const decoder = new TextDecoder()
function answerColorQueries(chunk: Uint8Array | string, reply: (s: string) => void) {
  pendingOut = (pendingOut + (typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true }))).slice(-4096)
  const re = /\x1b\](4|10|11)((?:;[^\x07\x1b]*)+)(\x07|\x1b\\)/g
  let m: RegExpExecArray | null
  let consumed = 0
  while ((m = re.exec(pendingOut))) {
    const [, code, params, end] = m
    const parts = params!.split(";").slice(1)
    if (code === "4") {
      for (let i = 0; i + 1 < parts.length; i += 2) {
        const hex = OUTER_PALETTE[Number(parts[i])]
        if (parts[i + 1] === "?" && hex) reply(`\x1b]4;${parts[i]};${xspec(hex)}${end}`)
      }
    } else if (parts[0] === "?") reply(`\x1b]${code};${xspec(code === "10" ? OUTER_FG : OUTER_BG)}${end}`)
    consumed = re.lastIndex
  }
  pendingOut = pendingOut.slice(consumed)
}
/** whether an OSC reply written to a PTY reaches the program inside it. */
async function probeOscReplies(): Promise<boolean> {
  const listener = path.join(tmp, "osc-probe.cjs")
  writeFileSync(
    listener,
    `process.stdin.setRawMode(true)
process.stdin.on("data", (d) => d.toString("latin1").includes("]11;rgb:") && process.stdout.write("got-reply\\n"))
process.stdout.write("ready\\n")
setTimeout(() => process.exit(0), 1500)
`,
  )
  let out = ""
  const p = Bun.spawn([process.execPath, listener], {
    terminal: { cols: 80, rows: 5, data: (_t, d) => void (out += new TextDecoder().decode(d)) },
  })
  while (!out.includes("ready")) {
    if (p.exitCode !== null) throw new Error("the OSC probe exited early: " + JSON.stringify(out))
    await Bun.sleep(50)
  }
  p.terminal!.write("\x1b]11;rgb:1010/1818/2020\x1b\\")
  await p.exited
  return out.includes("got-reply")
}
const oscRepliesDropped = !(await probeOscReplies())
const tui = Bun.spawn([process.execPath, MAIN], {
  cwd: repo,
  env,
  terminal: {
    cols: COLS,
    rows: ROWS,
    data: (t, d) => {
      answerColorQueries(d, (s) => t.write(s))
      screen.write(d)
    },
  },
})
// like a real terminal, the screen answers the dashboard's other queries.
screen.onData((d) => tui.terminal?.write(d))
const show = async (label: string) => {
  await new Promise<void>((r) => screen.write("", r))
  const buf = screen.buffer.active
  const lines: string[] = []
  for (let y = 0; y < ROWS; y++) lines.push(buf.getLine(buf.viewportY + y)?.translateToString(true) ?? "")
  while (lines.length && !lines.at(-1)!.trim()) lines.pop()
  console.log(`\n──────── ${label} ────────\n` + lines.join("\n"))
}
const key = async (s: string, wait = 700) => {
  tui.terminal!.write(s)
  await Bun.sleep(wait)
}

const checks: [string, boolean | "skip", string][] = []
const check = (name: string, ok: boolean | "skip", detail = "") => {
  checks.push([name, ok, detail])
  console.log(`${ok === "skip" ? "skip" : ok ? "ok  " : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`)
}
/** row and column of the first match on screen. */
const find = (needle: string) => {
  const buf = screen.buffer.active
  for (let y = 0; y < ROWS; y++) {
    const x = (buf.getLine(buf.viewportY + y)?.translateToString(true) ?? "").indexOf(needle)
    if (x >= 0) return { x, y }
  }
  return null
}
/** SGR mouse report (1-based cells): button 0 press, motion with it held, release. */
const mouse = (kind: "down" | "drag" | "up", x: number, y: number) =>
  tui.terminal!.write(`\x1b[<${kind === "drag" ? 32 : 0};${x + 1};${y + 1}${kind === "up" ? "m" : "M"}`)

const screenText = () => {
  const buf = screen.buffer.active
  let s = ""
  for (let y = 0; y < ROWS; y++) s += (buf.getLine(buf.viewportY + y)?.translateToString(true) ?? "") + "\n"
  return s
}

try {
  const started = Date.now()
  // the start screen: the wordmark, what happened while loading, then Enter to start.
  while (!screenText().includes("enter to start") && Date.now() - started < 20000) await Bun.sleep(100)
  console.log(`start screen ready after ${Date.now() - started} ms`)
  await show("start screen")
  const splash = screenText()
  // the wordmark and pickaxe at rest, row by row, as the art module draws them.
  const restRows = lockupRows({ deg: REST, sparks: 0 }).map((runs) =>
    runs
      .map((r) => r.text)
      .join("")
      .trimEnd(),
  )
  const artShown = (s: string) => restRows.every((row) => s.includes(row))
  check(
    "start screen shows the wordmark and pickaxe",
    artShown(splash) && splash.includes("parallel coding agents, orchestrated"),
  )
  check(
    "start screen reports the real steps",
    /✓ daemon (started|running)/.test(splash) &&
      /✓ (\d+ sessions?|no sessions yet)/.test(splash) &&
      !/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/.test(splash),
    splash
      .match(/✓ .*/g)
      ?.map((l) => l.trim())
      .join(" | ") ?? "no steps",
  )
  check(
    "and the rest of the boot, each line with when it happened",
    /\[ +\d+\.\d{3}\] ✓ daemon/.test(splash) &&
      /✓ (\d+ accounts? ·|no accounts yet)/.test(splash) &&
      /✓ (agents: |no agents installed)/.test(splash) &&
      /✓ (\d+ projects? saved|no projects saved yet)/.test(splash) &&
      /✓ arco agent/.test(splash),
  )
  check("and that a newer arco is out", /✓ arco 9\.9\.9 is out \(this is /.test(splash))
  const entered = Date.now()
  await key("\r", 0)
  // Enter swings the pickaxe while "starting arco code" fills, then the projects open.
  let loader = false
  let swung = false
  // (the start screen says it's out too; the update screen has its buttons)
  const updateShown = () => screenText().includes("s skip 9.9.9")
  while (!screenText().includes("─ Projects ─") && !updateShown() && Date.now() - entered < 20000) {
    const s = screenText()
    if (s.includes("starting arco")) loader = true
    if (loader && !swung && !artShown(s)) {
      swung = true
      await show("pickaxe swinging")
    }
    await Bun.sleep(25)
  }
  check("enter shows the loader and swings the pickaxe", loader && swung)
  const opened = Date.now() - entered
  await Bun.sleep(300)
  // once per start, over the tabs: the newer arco, and what to do about it. this one runs from source, so it can't
  // update itself and says how.
  await show("a newer arco is out")
  check(
    "then the update screen comes up once, over the tabs",
    opened >= SWING_MS &&
      ["arco 9.9.9 is out", "You have ", "can't update itself (source): git pull", "n not now", "s skip 9.9.9"].every(
        (t) => screenText().includes(t),
      ),
    `${opened} ms (swing ${SWING_MS} ms)`,
  )
  await key("n", 500)
  check(
    "not now: the projects, the header still saying it's out",
    screenText().includes("─ Projects ─") && screenText().includes("↑ arco 9.9.9 is out"),
  )
  await show("projects")
  // nothing is saved yet: the repo arco was started in is offered, and selected.
  check(
    "the repo arco started in is offered",
    Boolean(find("› + demo")) && screenText().includes("this folder · not saved yet"),
  )
  // the other tabs: the logins agents run with, graphs of what the agents did, and the profile for
  // each kind of work.
  await key("2", 0)
  const listing = Date.now()
  while (
    !(screenText().includes("Claude Code") && screenText().includes("your normal login")) &&
    Date.now() - listing < 20000
  )
    await Bun.sleep(100)
  await show("accounts tab")
  check(
    "2 shows each provider's logins, the default starred",
    ["Claude Code", "Codex", "★ default", "your normal login"].every((t) => screenText().includes(t)),
  )
  // once the agents answer, the keys offered fit the account: sign in, or sign in again / out.
  const asking = Date.now()
  while (screenText().includes("checking…") && Date.now() - asking < 30000) await Bun.sleep(200)
  await show("accounts: who each is signed in as")
  check(
    "the sign-in keys follow whether the account is signed in",
    !screenText().includes("checking…") && /⏎ sign in|l sign in again {2}o sign out/.test(screenText()),
    screenText().includes("checking…") ? "still checking" : "",
  )
  await key("a", 500)
  await show("adding an account")
  check(
    "a offers a new account with its own profile folder",
    screenText().includes("Add an account") && screenText().includes("own profile folder"),
  )
  await key("\x1b[B", 400) // ↓: runs on Vercel AI Gateway instead of its own sign-in
  await show("adding a gateway account")
  check(
    "↓ offers a gateway, with a key to give next",
    screenText().includes("on Vercel AI Gateway with the key you give next") &&
      screenText().includes("add, then its key"),
  )
  await key("\r", 1500) // named after the gateway: claude:vercel
  await show("its key")
  check(
    "a gateway account asks for its key straight away",
    screenText().includes("API key for claude:vercel") && screenText().includes("it won't show"),
  )
  for (const ch of "vck_typed") await key(ch, 60)
  await Bun.sleep(300)
  await show("the key, typed")
  check(
    "the key shows only as dots",
    screenText().includes("•••••••••") && screenText().includes("9 characters") && !screenText().includes("vck_typed"),
  )
  await key("\x1b", 400)
  check("esc puts it away unsaved", !screenText().includes("API key for"))
  await key("3", 0)
  const reading = Date.now()
  while (!screenText().includes("This machine") && Date.now() - reading < 20000) await Bun.sleep(100)
  await show("skills tab")
  check(
    "3 shows this project's skills and this machine's",
    ["Installed", "Discover", "Plugins", "This project", "This machine", "c check updates"].every((t) =>
      screenText().includes(t),
    ),
  )
  await key("4", 0)
  const graphing = Date.now()
  const overview = [
    "Overview",
    "Activity · prompts per day",
    "Active days",
    "Longest streak",
    "Work over time",
    "Prompts",
    "Cost",
  ]
  while (!overview.every((t) => screenText().includes(t)) && Date.now() - graphing < 20000) await Bun.sleep(100)
  await show("activity tab")
  check(
    "4 shows the activity graphs",
    overview.every((t) => screenText().includes(t)),
  )
  await key("\x1b[C", 500)
  await show("activity: accounts and models")
  check(
    "→ shows accounts and models, by provider",
    ["provider", "Accounts · tokens", "Tokens per day by model", "Models · tokens by kind"].every((t) =>
      screenText().includes(t),
    ),
  )
  await key("\x1b[C", 500)
  await show("activity: projects")
  check(
    "→ again shows the projects, reviews and merges",
    ["Projects · last 14 days", "Reviews and merges"].every((t) => screenText().includes(t)),
  )
  await key("5", 800)
  await show("settings tab")
  check(
    "5 shows a profile for every task type and review, account included",
    ["TASK TYPE", "ACCOUNT", "Frontend + backend", "Minor bug fix", "Review"].every((t) => screenText().includes(t)),
  )
  check(
    "and what every session does after a restart or a usage limit",
    [
      "Sessions · what every session does",
      "continue after arco restarts",
      "resume when its limit resets",
      "tell you when it needs you",
    ].every((t) => screenText().includes(t)),
  )
  // the tab scrolls: PageDown shows what's below, arco's font among it.
  await key("\x1b[6~", 600)
  await show("settings, further down")
  check(
    "PageDown scrolls to how arco tells you, and keeps the computer awake",
    ["Notifications and power", "desktop notification", "keep the computer awake"].every((t) =>
      screenText().includes(t),
    ),
  )
  check(
    "and to the display: icons, and arco's font with how to get it",
    ["─ Display", "Nerd Font icons", "OpenMono Nerd", "not installed · F shows it", "SIL Open Font License"].every(
      (t) => screenText().includes(t),
    ),
  )
  await key("\x1b[6~", 600)
  await show("settings, updates")
  check(
    "and to updates: the version and the newer one, how it's installed, and the switches",
    [
      "─ Updates",
      "9.9.9 is out · U updates",
      "a source checkout · git pull",
      "look for updates",
      "install them on their own",
    ].every((t) => screenText().includes(t)),
  )
  // F: arco's font beside what the terminal has now; nothing is downloaded unless asked.
  await key("F", 700)
  await show("arco's font, beside yours")
  check(
    "F shows arco's font beside the terminal's, and asks before getting it",
    [
      "arco's font",
      "NOW",
      "WITH OPENMONO NERD",
      "plain symbols",
      "Nerd Font icons",
      "⏎ get it and use it",
      "n not now",
      "x don't ask again",
      "about 11 MB",
    ].every((t) => screenText().includes(t)),
  )
  const notNow = find("n not now")
  if (notNow) {
    mouse("down", notNow.x + 1, notNow.y)
    mouse("up", notNow.x + 1, notNow.y)
    await Bun.sleep(600)
  }
  check(
    "a click on not now puts it away, nothing downloaded",
    screenText().includes("─ Updates") &&
      !screenText().includes("WITH OPENMONO NERD") &&
      !existsSync(path.join(tmp, "fonts")),
  )
  await key("\x1b[5~", 600)
  await key("\x1b[5~", 600)
  check(
    "and where a session at its usage limit goes on",
    ["At its usage limit", "go on elsewhere by itself", "No accounts yet"].every((t) => screenText().includes(t)),
  )
  // W edits the list: a adds an account, then its model.
  await key("W", 500)
  await key("a", 800)
  await show("adding an account to go on with")
  check("W then a offers the accounts to go on with", screenText().includes("go on with which account"))
  await key("\r", 600)
  check("then the model on it", screenText().includes("model on antigravity:default"))
  await key("\r", 800)
  await show("one account to go on with")
  check(
    "and it's in the list, with whether it could take the work now",
    /1 {2}antigravity:default\s+default model\s+(free|…)/.test(screenText()),
  )
  await key("\x1b", 400)
  await key("w", 600)
  check("w turns going on elsewhere on for every session", screenText().includes("go on elsewhere at its limit, on"))
  await key("w", 400)
  // a click on a tab opens it.
  const agentTab = find("6 Agent")!
  mouse("down", agentTab.x + 1, agentTab.y)
  mouse("up", agentTab.x + 1, agentTab.y)
  await Bun.sleep(800)
  await show("agent tab")
  check(
    "6 shows the arco agent's chat: what it runs on, and how to change it",
    ["The arco agent runs arco for you", "● Claude Code", "w changes the agent", "ask the arco agent"].every((t) =>
      screenText().includes(t),
    ),
  )
  if (Bun.which("node")) {
    await key("\r", 400)
    check("⏎ writes to it", screenText().includes("WRITING"))
    await key("hello there", 300)
    await key("\r", 0)
    const asked = Date.now()
    while (!screenText().includes("ok: hello there") && Date.now() - asked < 20000) await Bun.sleep(150)
    await Bun.sleep(400)
    await show("the arco agent's chat")
    check(
      "a message gets its answer, in arco's own chat: the message, who answered, the reply",
      ["› hello there", "◆ Claude Code", "ok: hello there"].every((t) => screenText().includes(t)),
    )
    // the agent asks whether a tool may run: the chat asks, y allows it.
    await key("ask Bash", 300)
    await key("\r", 0)
    const asking = Date.now()
    while (!screenText().includes("y allow") && Date.now() - asking < 20000) await Bun.sleep(150)
    await show("the arco agent asks")
    check(
      "what the agent asks to run is asked in the chat",
      ["asks to run Bash", "echo hi", "y allow", "n no"].every((t) => screenText().includes(t)),
    )
    await key("y", 0)
    const told = Date.now()
    while (!screenText().includes("Bash was allowed") && Date.now() - told < 20000) await Bun.sleep(150)
    check("y allows it, and the agent goes on", screenText().includes("Bash was allowed"))

    // the box: ↑ brings back earlier messages, ↓ goes forward again.
    const count = (t: string) => screenText().split(t).length - 1
    const asks = count("ask Bash")
    await key("\x1b[A", 400)
    check("↑ in the empty box brings back the last message", count("ask Bash") === asks + 1)
    await key("\x1b[B", 400)
    check("↓ goes forward again, to the empty box", count("ask Bash") === asks)
    // ctrl+s puts what's written aside, and brings it back.
    await key("later thing", 300)
    await key("\x13", 400)
    check("ctrl+s puts it aside", screenText().includes("Put aside") && !screenText().includes("later thing"))
    await key("\x13", 400)
    await show("what was put aside")
    check("ctrl+s with nothing written lists what was put aside", screenText().includes("put aside (1)"))
    await key("\r", 400)
    check("⏎ writes it again", screenText().includes("later thing") && !screenText().includes("put aside (1)"))
    await key("\x7f".repeat(12), 300)
    // @ offers the files of the chat's folder: tab puts one in.
    await key("@NOTE", 900)
    await show("an @ mention")
    check(
      "@ offers files as they're written",
      screenText().includes("@NOTES.md") && screenText().includes("tab or ⏎ put it in"),
    )
    await key("\t", 400)
    check("tab puts it in", screenText().includes("@NOTES.md") && !screenText().includes("tab or ⏎ put it in"))
    await key("\x7f".repeat(12), 300)
    // ctrl+t hides tool calls and thinking.
    await key("\x14", 500)
    check("ctrl+t hides tool calls", screenText().includes("tools hidden") && !screenText().includes("✓ Bash"))
    await key("\x14", 500)
    check("ctrl+t shows them again", !screenText().includes("tools hidden"))
    // ctrl+f finds in the chat.
    await key("\x06", 400)
    await key("hello", 500)
    await show("find in the chat")
    check("ctrl+f finds what the chat says", /find .*\d\/2/.test(screenText()))
    await key("\x1b", 400)
    check("esc puts find away", !/⏎ older/.test(screenText()))
    // ctrl+↑ picks a message: a reply can be forked, a message of yours edited.
    await key("\x1b[1;5A", 400)
    let tries = 0
    while (!screenText().includes("f fork") && tries++ < 8) await key("\x1b[A", 250)
    check(
      "ctrl+↑ picks a message; on a reply, f forks a chat from it",
      screenText().includes("f fork a new chat from here"),
    )
    tries = 0
    while (!screenText().includes("e edit from here") && tries++ < 8) await key("\x1b[A", 250)
    check("on a message of yours, e edits from it", screenText().includes("e edit from here"))
    await key("e", 400)
    await show("editing a message")
    check("e puts it in the box to edit", screenText().includes("editing #"))
    await key("\x7f".repeat(20) + "edited words", 300)
    await key("\r", 0)
    const edited = Date.now()
    while (!screenText().includes("goes on from there") && Date.now() - edited < 20000) await Bun.sleep(150)
    await Bun.sleep(600)
    await show("after an edit")
    check(
      "⏎ goes on from there; what came after is set aside",
      screenText().includes("goes on from there; what came after is set aside"),
    )
    await key("\x1d", 500)
    check(
      "Ctrl+] (or esc) stops writing",
      !screenText().includes("WRITING") && !screenText().includes("writing to the arco agent"),
    )
    await key("w", 800)
    await show("what the chat runs on")
    check(
      "w chooses what it runs on: the agent, the account, the model and the effort",
      ["what this chat runs on", "AGENT", "ACCOUNT", "MODEL", "EFFORT", "Claude Code"].every((t) =>
        screenText().includes(t),
      ),
    )
    await key("\x1b", 500)
    check("esc puts it away", !screenText().includes("what this chat runs on"))
  }
  await key("1", 600)
  check("1 goes back to the projects", Boolean(find("› + demo")))
  // Esc on the home tabs: arco code over its shuffling pixels, not the start screen again.
  await key("\x1b", 900)
  await show("esc on the home tabs")
  const ambient = screenText()
  check(
    "esc on the home tabs shows arco code over shuffling pixels",
    ambient.includes("parallel coding agents, orchestrated") &&
      ambient.includes("to go back") &&
      !ambient.includes("enter to start") &&
      /[▀▄█]/.test(ambient.split("\n").slice(0, 3).join("")),
  )
  await Bun.sleep(400)
  check("and the pixels keep moving", screenText() !== ambient)
  await key(" ", 700)
  check("any key goes back to the tab it came from", Boolean(find("› + demo")))
  // copying: drag over text and it's copied when the mouse is let go; Ctrl+C alone asks before it quits.
  const row = find("› + demo")!
  mouse("down", row.x, row.y)
  await Bun.sleep(60)
  mouse("drag", row.x + 4, row.y)
  await Bun.sleep(60)
  mouse("drag", row.x + 7, row.y)
  await Bun.sleep(60)
  mouse("up", row.x + 7, row.y)
  await Bun.sleep(700)
  const copiedFile = path.join(tmp, "copied.txt")
  const copied = existsSync(copiedFile) ? readFileSync(copiedFile, "utf8") : ""
  check(
    "dragging over text copies it, and says so",
    copied.includes("demo") && /copied \d+ characters?/.test(screenText()),
    JSON.stringify(copied),
  )
  // Ctrl+C copies what's still selected (and lets go of it); with nothing selected it asks before quitting.
  rmSync(copiedFile, { force: true })
  await key("\x03", 700)
  check("Ctrl+C copies what's selected", existsSync(copiedFile) && readFileSync(copiedFile, "utf8").includes("demo"))
  await key("\x03", 700)
  check(
    "and with nothing selected asks again instead of quitting",
    screenText().includes("Ctrl+C again to quit") && tui.exitCode === null,
  )
  await Bun.sleep(1600)
  // a click on the row already selected opens it, as Enter does.
  const here = find("› + demo")!
  mouse("down", here.x + 2, here.y)
  mouse("up", here.x + 2, here.y)
  await Bun.sleep(600)
  await show("naming the new project")
  check(
    "a new project is named after its folder by default",
    screenText().includes("─ New project ─") && /name\s+demo\s+│/.test(screenText()),
  )
  await key("\r", 0)
  const saving = Date.now()
  while (!screenText().includes("─ Sessions · ") && Date.now() - saving < 10000) await Bun.sleep(100)
  check("saving it opens its dashboard", screenText().includes("─ Sessions · ") && Boolean(find("arco code  demo")))
  await Bun.sleep(1500) // let the embedded terminal attach and draw
  await show("dashboard")
  const diffTab = find("2 Diff")!
  mouse("down", diffTab.x + 1, diffTab.y)
  mouse("up", diffTab.x + 1, diffTab.y)
  await Bun.sleep(800)
  check("a click on a view tab opens it", screenText().includes("[ ] file"))
  const termTab = find("1 Terminal")!
  mouse("down", termTab.x + 1, termTab.y)
  mouse("up", termTab.x + 1, termTab.y)
  await Bun.sleep(800)
  await key("\r", 1200) // focus the embedded terminal of the selected session
  await key(
    process.platform === "win32" ? "Write-Output ('typed-from-' + 'dashboard')\r" : "echo typed-from-dashboard\r",
    2000,
  )
  await show("typing into the selected session")
  // an agent that draws in truecolor, in palette colours and in its default colours. the words are
  // joined at run time so that only the output, not the typed command, contains them.
  await key(
    `node -e "console.log(process.env.NO_COLOR === undefined ? '\\x1b[38;2;255;0;0m' + 'truecolor' + '-red\\x1b[0m \\x1b[36m' + 'palette' + '-cyan\\x1b[0m ' + 'default' + '-text' : 'NO_COLOR' + ' is set')"\r`,
    2500,
  )
  const cellAt = (needle: string) => {
    const at = find(needle)
    return at ? screen.buffer.active.getLine(screen.buffer.active.viewportY + at.y)?.getCell(at.x) : undefined
  }
  const fgAt = (needle: string) => {
    const cell = cellAt(needle)
    return cell ? (cell.isFgRGB() ? cell.getFgColor() : -1) : null
  }
  const bgAt = (needle: string) => {
    const cell = cellAt(needle)
    return cell ? (cell.isBgRGB() ? cell.getBgColor() : -1) : null
  }
  const hexOf = (v: number | null) =>
    v === null ? "not on screen" : v < 0 ? "not RGB" : "#" + v.toString(16).padStart(6, "0")
  check(
    "agents don't inherit NO_COLOR from whoever started the daemon",
    !find("NO_COLOR is set") && Boolean(find("truecolor-red")),
  )
  check("truecolor reaches the dashboard exactly", fgAt("truecolor-red") === 0xff0000, hexOf(fgAt("truecolor-red")))
  // the dashboard learns the outer terminal's colours from its replies to OSC 4/10/11 queries.
  // Windows' built-in console host drops OSC on input (Windows Terminal passes it), so under it the
  // dashboard can't learn them and these two can't be checked here.
  const unanswerable = oscRepliesDropped ? "skip" : null
  const why = "this PTY drops OSC replies on input, as Windows' built-in console does"
  check(
    "palette colours use the outer terminal's own shade",
    unanswerable ?? fgAt("palette-cyan") === parseInt(OUTER_PALETTE[6]!, 16),
    unanswerable ? why : `${hexOf(fgAt("palette-cyan"))}, terminal's cyan #${OUTER_PALETTE[6]}`,
  )
  check(
    "default text and background are the outer terminal's",
    unanswerable ??
      (fgAt("default-text") === parseInt(OUTER_FG, 16) && bgAt("default-text") === parseInt(OUTER_BG, 16)),
    unanswerable
      ? why
      : `${hexOf(fgAt("default-text"))} on ${hexOf(bgAt("default-text"))}, terminal's #${OUTER_FG} on #${OUTER_BG}`,
  )
  await key("\x1d") // Ctrl+] back to the dashboard

  // resizing the sidebar: keys, then dragging its edge; the main card follows and the width is kept.
  // the main card starts at the second card corner on the row under the header.
  const tabX = () => {
    const buf = screen.buffer.active
    return (buf.getLine(buf.viewportY + 1)?.translateToString(true) ?? "").indexOf("╭", 1)
  }
  const x0 = tabX()
  await key(">", 300)
  await key(">", 900)
  check("> widens the sidebar", tabX() === x0 + 8, `pane starts at column ${x0} → ${tabX()}`)
  await key("<", 900)
  check("< narrows it", tabX() === x0 + 4, `→ ${tabX()}`)
  const handle = tabX() - 1
  mouse("down", handle, 10)
  await Bun.sleep(150)
  mouse("drag", handle + 6, 10)
  await Bun.sleep(150)
  mouse("drag", 70, 10)
  await Bun.sleep(150)
  mouse("up", 70, 10)
  await Bun.sleep(1200)
  check("dragging the edge resizes it", tabX() === 71, `edge dragged to column 70, main card starts at ${tabX()}`)
  await show("sidebar dragged wider")
  const saved = path.join(tmp, "home", "ui.json")
  check(
    "the width is remembered",
    existsSync(saved) && JSON.parse(readFileSync(saved, "utf8")).sidebarWidth === 70,
    existsSync(saved) ? readFileSync(saved, "utf8").trim() : "no ui.json",
  )
  mouse("down", 70, 10)
  mouse("drag", 38, 10)
  mouse("up", 38, 10)
  await Bun.sleep(900)
  await key("2", 2500)
  await show("diff view")
  // { } step through turns; a shell takes none.
  await key("{", 900)
  check(
    "{ in the diff view steps through turns (a shell has none)",
    screenText().includes("has no turns to step through yet"),
  )
  await key("n", 900)
  await show("new session dialog")
  check("a new agent can choose the project's repo", /repo\s+◂ {1,2}demo/.test(screenText()))
  check(
    "a new agent has a task type, model and effort",
    /type\s+◂ {1,2}General/.test(screenText()) && /model\s+◂/.test(screenText()) && screenText().includes("effort"),
  )
  await key("\x1b")
  await key("1", 600)
  // the outside agent works in another folder: f shows every project's sessions.
  check("the dashboard shows only the project's sessions", !find("write the launch post"))
  await key("f", 600)
  check("f shows every project", Boolean(find("write the launch post")))
  for (let i = 0; i < 4; i++) await key("j", 250)
  await show("outside agent selected")
  await key("3", 2500)
  await show("activity view: usage from the agent's records")
  await key("1", 400)
  // Esc goes back to the projects, where the project is saved with what its agents are doing.
  await key("\x1b", 1200)
  await show("back to the projects")
  check(
    "esc goes back to the saved project",
    Boolean(find("› demo")) && /› demo\s+1 repo · \d+ (working|waiting)/.test(screenText()),
  )
  // another project from a folder: n browses from where arco started; ← goes up, typing filters.
  await key("n", 600)
  await key("\x1b[D", 600) // ←
  for (const ch of "blo") await key(ch, 150)
  await Bun.sleep(400)
  await show("choosing a folder, filtered")
  check(
    "the folder browser lists and filters folders",
    screenText().includes("─ Open a folder") && Boolean(find("› blog")) && !find("demo  git"),
  )
  await key("\r", 600) // into blog
  await key("\r", 600) // "use this folder" is all there is: choose it
  check(
    "a chosen folder is named after itself",
    screenText().includes("─ New project ─") && /name\s+blog\s+│/.test(screenText()),
  )
  await key("\r", 0)
  const blogAt = Date.now()
  while (!find("arco code  blog") && Date.now() - blogAt < 10000) await Bun.sleep(100)
  await Bun.sleep(600)
  check(
    "it opens with the agents working in that folder",
    Boolean(find("arco code  blog")) && Boolean(find("write the launch post")),
  )
  await key("\x1b", 1200)
  await show("two projects, most recent first")
  check("the list starts with the most recently opened", (find("› blog")?.y ?? 99) < (find("demo ")?.y ?? -1))
  // an update restarts the daemon: the dashboard waits for the new one and comes back where it was.
  await key("j", 300)
  await key("\r", 0)
  const demoAt = Date.now()
  while (!find("arco code  demo") && Date.now() - demoAt < 10000) await Bun.sleep(100)
  await Bun.sleep(800)
  await key("j", 600)
  // a session's own settings: e opens them, → changes one at once.
  await key("e", 600)
  await show("a session's own settings")
  check(
    "e opens the session's own settings, each following its default",
    screenText().includes("Settings for") && /continue after arco restarts\s+default \(on\)/.test(screenText()),
  )
  await key("\x1b[C", 900)
  check("→ sets it for the session alone", screenText().includes("continue after arco restarts, on"))
  await key("\x1b[D", 900)
  await key("\x1b", 600)
  await show("before the daemon restarts")
  // the session shown, by its card's title.
  const shownTitle = /╮ ╭─ (.+?) {2}/.exec(screenText())?.[1] ?? "?"
  const restart = Bun.spawn([process.execPath, MAIN, "daemon", "restart", "--json"], {
    env,
    cwd: repo,
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  })
  let sawWait = false
  const restartAt = Date.now()
  while (Date.now() - restartAt < 30000) {
    if (screenText().includes("daemon is restarting")) sawWait = true
    if (restart.exitCode !== null && sawWait && find("arco code  demo")) break
    await Bun.sleep(50)
  }
  const restarted = JSON.parse((await new Response(restart.stdout).text()) || "null")
  await Bun.sleep(1500)
  await show("after the daemon restarted")
  check("the dashboard waits while the daemon restarts", sawWait)
  check(
    "then comes back on the new daemon, its agents continued",
    Boolean(find("arco code  demo")) && restarted?.continued?.length === 2,
    `${restarted?.continued?.length ?? "?"} continued`,
  )
  check("with the same session selected", Boolean(find(`╭─ ${shownTitle}  `)), shownTitle)
  // the old screen is replayed, but the replies to its queries never reach the new shell as typing.
  await Bun.sleep(2500)
  check("the new shell gets no stray terminal replies", !screenText().includes("?1;2c"))
  // Ctrl+K: any session by its words; Enter goes to it.
  await key("\x0b", 700)
  for (const ch of "bump") await key(ch, 120)
  await Bun.sleep(400)
  await show("ctrl+k, filtered")
  check(
    "ctrl+k finds sessions by what they're called",
    screenText().includes("Find a session") && Boolean(find("▸ bump answer")) && !find("refactor hello  shell"),
  )
  await key("\r", 900)
  check("and enter selects the one found", Boolean(find("╭─ bump answer")))
  // a key moved in keybindings.json does the same.
  await key("\x10", 700)
  check("ctrl+p, added in keybindings.json, finds sessions too", screenText().includes("Find a session"))
  await key("\x1b", 600)
  c = await ArcoClient.connect({ client: "driver", autostart: false })
  await key("\x1b", 1200)
  await key("q", 1500)
  const code = await Promise.race([tui.exited, Bun.sleep(4000).then(() => "still running")])
  console.log("\nTUI exit:", code)
  const sessions = await c.request("session.list")
  console.log(
    "sessions still running after quitting the dashboard:",
    sessions.map((s: any) => `${s.id}:${s.status}`).join(" "),
  )
  const failed = checks.filter(([, ok]) => ok === false).length
  const skipped = checks.filter(([, ok]) => ok === "skip").length
  const skipNote = skipped ? ` (${skipped} skipped)` : ""
  console.log(failed ? `\n${failed} check(s) failed${skipNote}` : `\nall checks passed${skipNote}`)
} finally {
  registry.stop(true)
  tui.kill()
  await c.request("daemon.stop").catch(() => {})
  c.close()
  await Bun.sleep(700)
  rmSync(tmp, { recursive: true, force: true })
  process.exit(0)
}
