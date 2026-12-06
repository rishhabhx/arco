/**
 * live check with real agents on cheap models (spends a few tokens):
 *   bun packages/cli/test/live-agents.ts [claude] [codex] [opencode] [--review[=agent]] [--acp] [--restart]
 *
 * runs the agents in parallel, each in its own worktree of a throwaway repo, under an isolated arco
 * daemon. prints every status change, answers folder-trust and permission prompts, then stops,
 * resumes and sends a follow-up to check that each conversation continues. with --acp the agents
 * run over the Agent Client Protocol (approving permission requests automatically). an agent that
 * hits its usage limit is reported as blocked and skips the rest of its checks. with --restart the
 * daemon restarts while each agent is mid-answer, and each should continue its turn in the new one.
 * LIVE_KEEP=1 keeps the throwaway folder (each session's output.log is a recording of its terminal).
 */
import path from "node:path"
import os from "node:os"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import type { AgentKind } from "../../core/src/types.ts"

const MAIN = path.resolve(import.meta.dir, "../src/main.ts")
const MODELS: Record<string, string> = {
  claude: process.env.LIVE_CLAUDE_MODEL ?? "haiku",
  codex: process.env.LIVE_CODEX_MODEL ?? "gpt-6-luna",
  opencode: process.env.LIVE_OPENCODE_MODEL ?? "opencode/deepseek-v4.1-flash-free",
}
const args = process.argv.slice(2)
const wanted = args.filter((a) => a in MODELS)
const agents = (wanted.length ? wanted : Object.keys(MODELS)) as AgentKind[]
const reviewArg = args.find((a) => a === "--review" || a.startsWith("--review="))
const acp = args.includes("--acp")
const restartCheck = args.includes("--restart")
// the reviewer runs on its own cheap model; by default a different provider than the first agent.
const reviewer = reviewArg?.includes("=")
  ? reviewArg.split("=")[1]!
  : reviewArg
    ? agents[0] === "claude"
      ? "codex"
      : "claude"
    : null

// LIVE_BASE: where the throwaway repo goes (default: system temp).
const tmp = mkdtempSync(path.join(process.env.LIVE_BASE ?? os.tmpdir(), "arco-live-"))
const repo = path.join(tmp, "live-demo")
Object.assign(process.env, {
  ARCO_HOME: path.join(tmp, "home"),
  ARCO_SOCKET: process.platform === "win32" ? `\\\\.\\pipe\\arco-live-${process.pid}` : path.join(tmp, "s.sock"),
  ARCO_SELF: JSON.stringify([process.execPath, MAIN]),
  // read agents' records for arco's own sessions only; never list or snapshot other work.
  ARCO_WATCH: "managed",
})
delete process.env.ARCO_SESSION_ID

mkdirSync(repo, { recursive: true })
const git = (...a: string[]) => Bun.spawnSync(["git", ...a], { cwd: repo, windowsHide: true })
git("init", "-q", "-b", "main")
writeFileSync(path.join(repo, "README.md"), "# live demo\n")
git("add", "-A")
git("-c", "user.email=t@e", "-c", "user.name=t", "commit", "-qm", "init")

const { ArcoClient } = await import("@arco/core")
let c = await ArcoClient.connect({ client: "live" })
const t0 = Date.now()
const stamp = () => `${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s`
const last = new Map<string, string>()
const names = new Map<string, string>()
const listen = (c: Awaited<ReturnType<typeof ArcoClient.connect>>) =>
  c.on("session.updated", (s: any) => {
    // from the events, not the polls: a short turn can start and end between two polls.
    if (s.status === "working") for (const t of tracks) if (t.id === s.id) t.sawWorking = true
    const sig = `${s.status}${s.attention ? ":" + s.attention : ""} src=${s.meta.statusSource}${s.agentSessionId ? " native=" + String(s.agentSessionId).slice(0, 12) : ""}`
    if (last.get(s.id) === sig) return
    last.set(s.id, sig)
    console.log(`${stamp()}  ${(names.get(s.id) ?? s.agent).padEnd(9)} ${s.id}  ${sig}`)
    if (s.status === "failed") {
      void c.request("session.screen", { id: s.id }).then((r: any) =>
        console.log(
          r.text
            .split("\n")
            .filter((l: string) => l.trim())
            .slice(-14)
            .join("\n")
            .replace(/^/gm, "            | "),
        ),
      )
    }
  })
listen(c)
await c.request("subscribe")

type Track = {
  agent: string
  id: string
  sawWorking: boolean
  turns: number
  trustAnswered: number
  approvals: number
  file: string
  /** hit its usage limit: nothing more can be checked until it resets. */
  limited: boolean
}
const tracks: Track[] = []
for (const agent of agents) {
  const file = `hello-${agent}.txt`
  const s = await c.request("session.create", {
    agent,
    model: MODELS[agent],
    cwd: repo,
    worktree: true,
    ...(acp ? { transport: "acp", approve: "auto" } : {}),
    title: `live ${agent}`,
    prompt: `Create a file named ${file} in the current directory containing exactly one line: hello from ${agent}. Do nothing else and run no shell commands.`,
    cols: 120,
    rows: 34,
  })
  names.set(s.id, agent)
  tracks.push({ agent, id: s.id, sawWorking: false, turns: 0, trustAnswered: 0, approvals: 0, file, limited: false })
  console.log(
    `${stamp()}  started ${agent} (${MODELS[agent]}${acp ? ", over ACP" : ""}) as ${s.id} in ${s.worktreePath}`,
  )
}

const screen = async (id: string) => ((await c.request("session.screen", { id })) as { text: string }).text
const tail = (t: string, n = 12) =>
  t
    .split("\n")
    .filter((l) => l.trim())
    .slice(-n)
    .join("\n")
const send = (id: string, raw: string) => c.request("session.send", { id, raw })

/** answer the dialogs a first run in a new folder shows, and approve permission prompts. */
async function babysit(t: Track, s: any) {
  const text = await screen(t.id)
  if (s.meta.blocker === "usage limit") {
    if (!t.limited)
      console.log(
        `${stamp()}  ${t.agent.padEnd(9)} hit its usage limit; skipping its remaining checks:\n${tail(text, 4).replace(/^/gm, "            | ")}`,
      )
    t.limited = true
    return
  }
  if (s.meta.blocker && s.meta.blocker !== "folder trust") {
    console.log(`${stamp()}  ${t.agent.padEnd(9)} blocked by a ${s.meta.blocker} dialog (not answering it)`)
    return
  }
  if (s.meta.blocker === "folder trust" && t.trustAnswered < 3) {
    t.trustAnswered++
    // pick the "Yes" option: move the selection marker down until it's on a line containing "Yes".
    const lines = text.split("\n")
    const sel = lines.findIndex((l) => /^\s*[❯›>]/.test(l))
    const option = (l: string) => l.replace(/^\s*[❯›>]?\s*(\d+[.)]\s*)?/, "")
    const yes = sel < 0 ? -1 : lines.findIndex((l, i) => i >= sel && /^(yes|trust|allow|continue)\b/i.test(option(l)))
    const downs = sel >= 0 && yes > sel ? yes - sel : 0
    console.log(`${stamp()}  ${t.agent.padEnd(9)} answering the folder-trust dialog (${downs} down, Enter)`)
    await send(t.id, "\x1b[B".repeat(downs) + "\r")
    return
  }
  const asks =
    s.attention === "permission" ||
    (/(allow|approve|permission|proceed)\?/i.test(text) && /(yes|allow)/i.test(text) && s.status !== "working")
  if (asks && t.approvals < 6) {
    t.approvals++
    console.log(
      `${stamp()}  ${t.agent.padEnd(9)} approving a prompt (Enter):\n${tail(text, 6).replace(/^/gm, "            | ")}`,
    )
    await send(t.id, "\r")
  }
}

/** wait until check passes for every agent; `limitedToo` for checks that don't need the model to answer. */
async function until(
  label: string,
  ms: number,
  check: (t: Track, s: any) => Promise<boolean> | boolean,
  limitedToo = false,
) {
  const end = Date.now() + ms
  const done = new Set<string>()
  const open = () => tracks.filter((t) => !done.has(t.id) && (limitedToo || !t.limited))
  while (Date.now() < end && open().length) {
    const list: any[] = await c.request("session.list")
    for (const t of open()) {
      const s = list.find((x) => x.id === t.id)
      if (!s) continue
      if (s.status === "working") t.sawWorking = true
      if (await check(t, s)) {
        done.add(t.id)
        console.log(`${stamp()}  ${t.agent.padEnd(9)} ✓ ${label}`)
      } else await babysit(t, s)
    }
    await Bun.sleep(1500)
  }
  for (const t of open()) {
    console.log(
      `${stamp()}  ${t.agent.padEnd(9)} ✗ ${label} (timed out). Screen:\n${tail(await screen(t.id), 18).replace(/^/gm, "            | ")}`,
    )
  }
  return done
}

const results: Record<string, Record<string, string>> = {}
for (const t of tracks) results[t.agent] = {}
const mark = (done: Set<string>, key: string) => {
  for (const t of tracks)
    results[t.agent]![key] = done.has(t.id) ? "ok" : t.limited ? "blocked (usage limit)" : "FAILED"
}

try {
  // 1. first turn: the agent creates its file and goes back to waiting.
  const wtOf = async (id: string) => ((await c.request("session.get", { id })) as any).worktreePath as string
  mark(
    await until("turn finished and file written", 300_000, async (t, s) => {
      const p = path.join(await wtOf(t.id), t.file)
      return (
        t.sawWorking &&
        s.status === "waiting" &&
        !s.attention &&
        existsSync(p) &&
        readFileSync(p, "utf8").includes("hello from")
      )
    }),
    "first turn",
  )

  // 2. what arco learned from each agent's own records and hooks.
  await Bun.sleep(4000)
  if (process.env.LIVE_WAIT_TRANSCRIPT) {
    for (let i = 0; i < 12; i++) {
      const s: any = await c.request("session.get", { id: tracks[0]!.id })
      const tp = s.meta.transcriptPath as string | undefined
      console.log(`${stamp()}  transcript ${tp && existsSync(tp) ? "exists" : "missing"}`)
      if (tp && existsSync(tp)) break
      await Bun.sleep(5000)
    }
  }
  for (const t of tracks) {
    const s: any = await c.request("session.get", { id: t.id })
    const u = s.meta.usage
    const ev: any[] = await c.request("session.events", { id: t.id })
    const hooks = [
      ...new Set(ev.filter((e) => e.type.startsWith("hook:")).map((e) => e.type.split(":").slice(1).join(":"))),
    ]
    results[t.agent]!.native = s.agentSessionId ? "ok" : "missing"
    results[t.agent]!.status = String(s.meta.statusSource)
    results[t.agent]!.usage = u?.tokens
      ? `${u.tokens.input + u.tokens.cacheRead} in / ${u.tokens.output} out (${u.tokensSource})`
      : "unknown"
    results[t.agent]!.model = String(u?.model ?? "?")
    results[t.agent]!.limits = u?.limits ? u.limits.map((l: any) => `${l.name} ${l.usedPercent}%`).join(", ") : "-"
    results[t.agent]!.hooks = hooks.join(" ") || "-"
    const tp = s.meta.transcriptPath as string | undefined
    results[t.agent]!.transcript = tp ? `${existsSync(tp) ? "exists" : "MISSING"} ${tp}` : "-"
    const d: any = await c.request("session.diff", { id: t.id })
    results[t.agent]!.diff = d.files.map((f: any) => `${f.status} ${f.path}`).join(", ") || "none"
  }

  // 3. stop, resume, follow up: the agent should remember what it did.
  for (const t of tracks) await c.request("session.stop", { id: t.id })
  mark(await until("stopped", 30_000, (_t, s) => ["stopped", "exited"].includes(s.status), true), "stop")
  for (const t of tracks) await c.request("session.resume", { id: t.id })
  mark(
    await until(
      "resumed and ready",
      90_000,
      async (t, s) => s.status === "waiting" && !s.attention && (await screen(t.id)).length > 0,
      true,
    ),
    "resume",
  )
  await Bun.sleep(3000)
  for (const t of tracks) {
    t.sawWorking = false
    await c.request("session.send", {
      id: t.id,
      text: "What is the first word of the line you wrote into that file? Reply with only that word in uppercase.",
    })
  }
  mark(
    await until(
      "answered the follow-up from memory",
      180_000,
      async (t, s) => t.sawWorking && s.status === "waiting" && (await screen(t.id)).includes("HELLO"),
    ),
    "remembers after resume",
  )

  // 4. optional: another agent reviews the first session's work from a snapshot worktree.
  if (reviewer && tracks[0]) {
    const rv: any = await c.request("session.review", {
      id: tracks[0].id,
      agent: reviewer as AgentKind,
      model: MODELS[reviewer],
    })
    names.set(rv.id, "reviewer")
    console.log(
      `${stamp()}  ${reviewer} (${MODELS[reviewer]}) reviews ${tracks[0].agent} as ${rv.id} in ${rv.worktreePath}`,
    )
    const rt: Track = {
      agent: "reviewer",
      id: rv.id,
      sawWorking: false,
      turns: 0,
      trustAnswered: 0,
      approvals: 0,
      file: "",
      limited: false,
    }
    const end = Date.now() + 300_000
    let r: any = rv
    while (Date.now() < end && !r.meta.reviewReady) {
      await Bun.sleep(2000)
      r = await c.request("session.get", { id: rv.id })
      if (!r.meta.reviewReady) await babysit(rt, r)
    }
    const author: any = await c.request("session.get", { id: tracks[0].id })
    results.review = {
      reviewer: `${reviewer} (${MODELS[reviewer]})`,
      written: r.meta.reviewReady ? "ok" : "FAILED",
      verdict: String(r.meta.verdict ?? "-"),
      "author sees verdict": author.meta.reviewVerdict === r.meta.verdict && r.meta.verdict ? "ok" : "FAILED",
      "author files untouched": existsSync(path.join(author.worktreePath, "ARCO_REVIEW.md")) ? "FAILED" : "ok",
    }
    if (!r.meta.reviewReady) console.log(tail(await screen(rv.id), 18))
  }
  // 5. optional: the daemon restarts mid-answer; each agent resumes and is asked to go on.
  if (restartCheck) {
    for (const t of tracks) {
      t.sawWorking = false
      await c.request("session.send", {
        id: t.id,
        text: "Without using any tools, write a 3000-word story about a lighthouse keeper in your reply. Number the paragraphs.",
      })
    }
    // restarted as soon as every one is at it, so none has finished.
    mark(await until("working on a long answer", 120_000, (t) => t.sawWorking), "long turn")
    // env given outright: a child started without it gets this process's environment from before the
    // isolation above, and would restart the real daemon.
    const p = Bun.spawnSync([process.execPath, MAIN, "daemon", "restart", "--json"], {
      env: { ...process.env },
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
    })
    const r = JSON.parse(p.stdout.toString() || "null")
    const ids = (l: any[] | undefined) =>
      l
        ?.map((x) => `${names.get(x.id) ?? x.id}${x.meta?.notContinued ? ` (${x.meta.notContinued})` : ""}`)
        .join(", ") || "-"
    console.log(`${stamp()}  daemon restarted mid-turn: continued ${ids(r?.continued)}; detached ${ids(r?.detached)}`)
    c = await ArcoClient.connect({ client: "live", autostart: false })
    listen(c)
    await c.request("subscribe")
    for (const t of tracks) t.sawWorking = false
    mark(
      await until("continued its turn after the restart", 240_000, async (t, s) => {
        if (!t.sawWorking || s.status !== "waiting" || s.attention) return false
        const ev: any[] = await c.request("session.events", { id: t.id })
        return ev.some((e) => e.type === "turn_continued")
      }),
      "continues after restart",
    )
    for (const t of tracks) console.log(`${t.agent}:\n${tail(await screen(t.id), 8).replace(/^/gm, "            | ")}`)
  }
} finally {
  console.log("\nRESULTS")
  for (const [agent, r] of Object.entries(results)) {
    console.log(`  ${agent}${MODELS[agent] ? ` (${MODELS[agent]})` : ""}`)
    for (const [k, v] of Object.entries(r)) console.log(`    ${k.padEnd(24)} ${v}`)
  }
  await c.request("daemon.stop").catch(() => {})
  c.close()
  await Bun.sleep(1500)
  if (process.env.LIVE_KEEP) console.log(`\nkept ${tmp}`)
  else
    try {
      rmSync(tmp, { recursive: true, force: true })
    } catch {}
  process.exit(0)
}
