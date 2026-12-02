/**
 * `arco acp-bridge [--prompt p] [--resume id] [--model m] [--approve ask|auto] -- <agent acp command>`
 *
 * Runs inside an arco session's terminal and drives an agent over the Agent Client Protocol: the
 * conversation is printed as a readable transcript, typed lines become prompts, and permission
 * requests are answered in the terminal (or approved automatically with --approve auto). Turn
 * start, turn end and permission waits are reported to the daemon exactly, as hook events, so
 * everything else in arco (attach, send, stop, resume, queue, pipelines) works unchanged.
 */
import { AcpConnection, AcpError, ACP_PROTOCOL_VERSION, ArcoClient } from "@arco/core"

const dim = (s: string) => `\x1b[2m${s}\x1b[0m`
const cyan = (s: string) => `\x1b[36m${s}\x1b[0m`
const red = (s: string) => `\x1b[31m${s}\x1b[0m`
const green = (s: string) => `\x1b[32m${s}\x1b[0m`
const out = (s: string) => process.stdout.write(s.replace(/\r?\n/g, "\r\n"))

export async function acpBridge(argv: string[]): Promise<number> {
  const sep = argv.indexOf("--")
  const own = sep >= 0 ? argv.slice(0, sep) : argv
  const agentArgv = sep >= 0 ? argv.slice(sep + 1) : []
  const opt = (name: string) => {
    const i = own.indexOf(name)
    return i >= 0 ? (own[i + 1] ?? null) : null
  }
  if (!agentArgv.length) {
    out(red("acp-bridge: pass the agent's ACP command after --\n"))
    return 2
  }
  const approve = opt("--approve") === "auto" ? "auto" : "ask"
  const model = opt("--model")
  const resumeId = opt("--resume")
  const firstPrompt = opt("--prompt")

  // Status goes to the daemon as hook events; without a daemon the bridge still works.
  const sessionId = process.env.ARCO_SESSION_ID ?? null
  let client: ArcoClient | null = null
  if (sessionId) client = await ArcoClient.connect({ autostart: false, client: "acp-bridge", timeoutMs: 3000 }).catch(() => null)
  const hook = (event: string, payload: Record<string, unknown> = {}) =>
    client?.request("hook", { sessionId, agent: "acp", event, payload }).catch(() => {})

  // Typed input: lines, folded together when they arrive in one burst (a pasted or sent message).
  const waiters: ((line: string) => void)[] = []
  const queued: string[] = []
  let partial = ""
  let burst: string[] = []
  let timer: ReturnType<typeof setTimeout> | null = null
  process.stdin.setEncoding("utf8")
  process.stdin.on("data", (d: string) => {
    partial += d.replace(/\x1b\[20[01]~/g, "")
    const lines = partial.split(/\r\n|\r|\n/)
    partial = lines.pop() ?? ""
    burst.push(...lines)
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      const text = burst.join("\n").trim()
      burst = []
      if (!text) return
      const w = waiters.shift()
      if (w) w(text)
      else queued.push(text)
    }, 120)
  })
  const nextInput = () => new Promise<string>((resolve) => (queued.length ? resolve(queued.shift()!) : waiters.push(resolve)))

  let inTurn = false
  let agentSession: string | null = null
  let lastTool = ""
  let midLine = false
  const conn = new AcpConnection(agentArgv, { cwd: process.cwd(), env: process.env as Record<string, string> }, {
    notify(method, params) {
      if (method !== "session/update") return
      const u = params?.update ?? {}
      switch (u.sessionUpdate) {
        case "agent_message_chunk":
          if (u.content?.type === "text") {
            out(u.content.text)
            midLine = !String(u.content.text).endsWith("\n")
          }
          break
        case "agent_thought_chunk":
          if (u.content?.type === "text") out(dim(u.content.text))
          break
        case "user_message_chunk":
          if (u.content?.type === "text") out(`${midLine ? "\n" : ""}${cyan("› ")}${u.content.text}\n`)
          midLine = false
          break
        case "tool_call":
          lastTool = u.title ?? u.kind ?? "tool"
          out(`${midLine ? "\n" : ""}${cyan("▸")} ${lastTool}${u.kind ? dim(` (${u.kind})`) : ""}\n`)
          midLine = false
          break
        case "tool_call_update":
          if (u.status === "completed") out(dim(`  ✓ ${u.title ?? lastTool}\n`))
          else if (u.status === "failed") out(red(`  ✗ ${u.title ?? lastTool}\n`))
          break
        case "plan":
          out(dim(`plan:\n${(u.entries ?? []).map((e: any) => `  ${e.status === "completed" ? "✓" : e.status === "in_progress" ? "●" : "·"} ${e.content}`).join("\n")}\n`))
          break
      }
    },
    async request(method, params) {
      if (method !== "session/request_permission") throw new AcpError(`arco doesn't provide ${method}`, -32601)
      const options: { optionId: string; name: string; kind: string }[] = params?.options ?? []
      const title = params?.toolCall?.title ?? params?.toolCall?.kind ?? "an action"
      if (approve === "auto") {
        const pick = options.find((o) => o.kind === "allow_once") ?? options.find((o) => o.kind?.startsWith("allow"))
        if (pick) {
          out(dim(`  approved automatically: ${title} (${pick.name})\n`))
          return { outcome: { outcome: "selected", optionId: pick.optionId } }
        }
      }
      out(`\n${cyan("?")} permission: ${title}\n${options.map((o, i) => `  ${i + 1}. ${o.name}`).join("\n")}\n${dim("type a number and Enter")}\n`)
      void hook("Notification", { notification_type: "permission_prompt", message: `Permission needed: ${title}` })
      for (;;) {
        const answer = (await nextInput()).trim()
        const n = Number(answer)
        if (Number.isInteger(n) && n >= 1 && n <= options.length) {
          void hook("UserPromptSubmit", { permission_answer: options[n - 1]!.name })
          return { outcome: { outcome: "selected", optionId: options[n - 1]!.optionId } }
        }
        out(dim(`type 1-${options.length}\n`))
      }
    },
  })

  const cleanup = () => conn.kill()
  process.on("exit", cleanup)
  for (const sig of ["SIGTERM", "SIGHUP"] as const) process.on(sig, () => process.exit(143))
  process.on("SIGINT", () => {
    if (inTurn && agentSession) {
      conn.notify("session/cancel", { sessionId: agentSession })
      out(dim("\n(cancelling…)\n"))
    }
  })
  void conn.exited.then((code) => {
    out(red(`\nthe agent exited (${code})${conn.stderr ? `: ${conn.stderr.trim().split("\n").slice(-2).join(" ")}` : ""}\n`))
    process.exit(code === 0 ? 0 : 1)
  })

  try {
    const init = await conn.request("initialize", {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "arco", version: "0.0.1" },
    })
    const name = init?.agentInfo?.name ?? agentArgv[0]
    let configOptions: any[] = []
    if (resumeId) {
      if (!init?.agentCapabilities?.loadSession) throw new Error(`${name} can't load earlier sessions over ACP`)
      out(dim(`[acp] ${name}: loading session ${resumeId}\n`))
      const r = await conn.request("session/load", { sessionId: resumeId, cwd: process.cwd(), mcpServers: [] })
      agentSession = resumeId
      configOptions = r?.configOptions ?? []
    } else {
      const r = await conn.request("session/new", { cwd: process.cwd(), mcpServers: [] })
      agentSession = r.sessionId
      configOptions = r?.configOptions ?? []
      out(dim(`[acp] ${name} session ${agentSession}\n`))
    }
    void hook("SessionStart", { session_id: agentSession, source: resumeId ? "resume" : "startup" })

    if (model) {
      const opt = configOptions.find((o) => o.id === "model" || o.category === "model")
      try {
        if (opt) await conn.request("session/set_config_option", { sessionId: agentSession, configId: opt.id, value: model })
        else await conn.request("session/set_model", { sessionId: agentSession, modelId: model })
        out(dim(`[acp] model ${model}\n`))
      } catch (e) {
        out(red(`[acp] couldn't select model ${model}: ${(e as Error).message}\n`))
      }
    }

    const turn = async (text: string) => {
      inTurn = true
      midLine = false
      void hook("UserPromptSubmit", { prompt: text.slice(0, 2000) })
      let stopReason = "error"
      try {
        const r = await conn.request("session/prompt", { sessionId: agentSession, prompt: [{ type: "text", text }] })
        stopReason = r?.stopReason ?? "end_turn"
        out(`${midLine ? "\n" : ""}${dim(`─ ${stopReason === "end_turn" ? "turn ended" : stopReason} ─`)}\n`)
      } catch (e) {
        out(`${midLine ? "\n" : ""}${red(`✗ ${(e as Error).message}`)}\n`)
      }
      inTurn = false
      midLine = false
      void hook("Stop", { stop_reason: stopReason })
    }

    if (firstPrompt && !resumeId) {
      out(`${cyan("› ")}${firstPrompt}\n`)
      await turn(firstPrompt)
    }
    for (;;) {
      out(green("› "))
      const text = await nextInput()
      await turn(text)
    }
  } catch (e) {
    out(red(`\n[acp] ${(e as Error).message}\n`))
    conn.kill()
    return 1
  }
}
