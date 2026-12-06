/**
 * `arco acp-bridge [--prompt p] [--resume id] [--model m] [--approve ask|auto] [--mcp json]
 *                  [--deny-edits] -- <agent acp command>`
 *
 * Runs inside an arco session's terminal and drives an agent over the Agent Client Protocol: the
 * conversation is printed as a readable transcript, typed lines become prompts, and permission
 * requests are answered in the terminal (or approved automatically with --approve auto). Turn
 * start, turn end (with the turn's reply) and permission waits are reported to the daemon exactly,
 * as hook events, so everything else in arco (attach, send, stop, resume, queue, pipelines,
 * sub-agents) works unchanged.
 *
 * --mcp gives the agent arco's tools ({command, args, env}) as an MCP server of the session.
 * --deny-edits refuses the agent's requests to edit, move or delete files (research sub-agents).
 */
import { AcpConnection, AcpError, ACP_PROTOCOL_VERSION, ArcoClient, VERSION } from "@arco/core"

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
  const denyEdits = own.includes("--deny-edits")
  const mcpServers: { name: string; command: string; args: string[]; env: { name: string; value: string }[] }[] = []
  const mcpArg = opt("--mcp")
  if (mcpArg) {
    try {
      const m = JSON.parse(mcpArg)
      mcpServers.push({
        name: "arco",
        command: String(m.command),
        args: (m.args ?? []).map(String),
        env: Object.entries(m.env ?? {}).map(([name, value]) => ({ name, value: String(value) })),
      })
    } catch {
      out(red("acp-bridge: --mcp takes JSON: {command, args, env}\n"))
      return 2
    }
  }

  // Status goes to the daemon as hook events; without a daemon the bridge still works.
  const sessionId = process.env.ARCO_SESSION_ID ?? null
  let client: ArcoClient | null = null
  if (sessionId)
    client = await ArcoClient.connect({ autostart: false, client: "acp-bridge", timeoutMs: 3000 }).catch(() => null)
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
  const nextInput = () =>
    new Promise<string>((resolve) => (queued.length ? resolve(queued.shift()!) : waiters.push(resolve)))

  // The transcript: chunks of one kind (the user's words, the reply, the agent's thinking) continue
  // a line; a change of kind, and every whole line (tool calls, status), starts a fresh one.
  let midLine = false
  let stream: "user" | "reply" | "thought" | null = null
  const chunk = (kind: "user" | "reply" | "thought", text: string) => {
    if (!text) return
    if (stream !== kind) {
      if (midLine) out("\n")
      if (kind === "user") out(cyan("› "))
      stream = kind
    }
    out(kind === "thought" ? dim(text) : text)
    midLine = !text.endsWith("\n")
  }
  const line = (styled: string) => {
    out(`${midLine ? "\n" : ""}${styled}\n`)
    midLine = false
    stream = null
  }

  let inTurn = false
  let reply = ""
  let agentSession: string | null = null
  let lastTool = ""
  const conn = new AcpConnection(
    agentArgv,
    { cwd: process.cwd(), env: process.env as Record<string, string> },
    {
      notify(method, params) {
        if (method !== "session/update") return
        const u = params?.update ?? {}
        const text = u.content?.type === "text" ? String(u.content.text ?? "") : ""
        switch (u.sessionUpdate) {
          case "agent_message_chunk":
            chunk("reply", text)
            if (inTurn) reply += text
            break
          case "agent_thought_chunk":
            chunk("thought", text)
            break
          case "user_message_chunk":
            chunk("user", text)
            break
          case "tool_call":
            lastTool = u.title ?? u.kind ?? "tool"
            line(`${cyan("▸")} ${lastTool}${u.kind ? dim(` (${u.kind})`) : ""}`)
            break
          case "tool_call_update":
            if (u.status === "completed") line(dim(`  ✓ ${u.title ?? lastTool}`))
            else if (u.status === "failed") line(red(`  ✗ ${u.title ?? lastTool}`))
            break
          case "plan":
            line(
              dim(
                `plan:\n${(u.entries ?? []).map((e: any) => `  ${e.status === "completed" ? "✓" : e.status === "in_progress" ? "●" : "·"} ${e.content}`).join("\n")}`,
              ),
            )
            break
        }
      },
      async request(method, params) {
        if (method !== "session/request_permission") throw new AcpError(`arco doesn't provide ${method}`, -32601)
        const options: { optionId: string; name: string; kind: string }[] = params?.options ?? []
        const title = params?.toolCall?.title ?? params?.toolCall?.kind ?? "an action"
        if (denyEdits && ["edit", "delete", "move"].includes(String(params?.toolCall?.kind ?? ""))) {
          const no = options.find((o) => o.kind === "reject_once") ?? options.find((o) => o.kind?.startsWith("reject"))
          line(dim(`  refused: ${title} (this agent only investigates)`))
          return no
            ? { outcome: { outcome: "selected", optionId: no.optionId } }
            : { outcome: { outcome: "cancelled" } }
        }
        if (approve === "auto") {
          const pick = options.find((o) => o.kind === "allow_once") ?? options.find((o) => o.kind?.startsWith("allow"))
          if (pick) {
            line(dim(`  approved automatically: ${title} (${pick.name})`))
            return { outcome: { outcome: "selected", optionId: pick.optionId } }
          }
        }
        line(
          `${cyan("?")} permission: ${title}\n${options.map((o, i) => `  ${i + 1}. ${o.name}`).join("\n")}\n${dim("type a number and Enter")}`,
        )
        void hook("Notification", { notification_type: "permission_prompt", message: `Permission needed: ${title}` })
        for (;;) {
          const answer = (await nextInput()).trim()
          const n = Number(answer)
          if (Number.isInteger(n) && n >= 1 && n <= options.length) {
            void hook("UserPromptSubmit", { permission_answer: options[n - 1]!.name })
            return { outcome: { outcome: "selected", optionId: options[n - 1]!.optionId } }
          }
          line(dim(`type 1-${options.length}`))
        }
      },
    },
  )

  const cleanup = () => conn.kill()
  process.on("exit", cleanup)
  for (const sig of ["SIGTERM", "SIGHUP"] as const) process.on(sig, () => process.exit(143))
  process.on("SIGINT", () => {
    if (inTurn && agentSession) {
      conn.notify("session/cancel", { sessionId: agentSession })
      line(dim("(cancelling…)"))
    }
  })
  void conn.exited.then((code) => {
    line(
      red(`the agent exited (${code})${conn.stderr ? `: ${conn.stderr.trim().split("\n").slice(-2).join(" ")}` : ""}`),
    )
    process.exit(code === 0 ? 0 : 1)
  })

  try {
    const init = await conn.request("initialize", {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "arco", version: VERSION },
    })
    const name = init?.agentInfo?.name ?? agentArgv[0]
    let configOptions: any[] = []
    if (resumeId) {
      if (!init?.agentCapabilities?.loadSession) throw new Error(`${name} can't load earlier sessions over ACP`)
      line(dim(`[acp] ${name}: loading session ${resumeId}`))
      const r = await conn.request("session/load", { sessionId: resumeId, cwd: process.cwd(), mcpServers })
      agentSession = resumeId
      configOptions = r?.configOptions ?? []
      line(dim("─ earlier conversation loaded ─"))
    } else {
      const r = await conn.request("session/new", { cwd: process.cwd(), mcpServers })
      agentSession = r.sessionId
      configOptions = r?.configOptions ?? []
      line(dim(`[acp] ${name} session ${agentSession}`))
    }
    void hook("SessionStart", { session_id: agentSession, source: resumeId ? "resume" : "startup" })

    const opt = configOptions.find((o) => o.id === "model" || o.category === "model")
    if (model && opt?.currentValue === model) line(dim(`[acp] model ${model}`))
    else if (model) {
      try {
        if (opt)
          await conn.request("session/set_config_option", { sessionId: agentSession, configId: opt.id, value: model })
        else await conn.request("session/set_model", { sessionId: agentSession, modelId: model })
        line(dim(`[acp] model ${model}`))
      } catch (e) {
        const why =
          e instanceof AcpError && e.code === -32601
            ? `${name} doesn't let clients choose a model`
            : (e as Error).message
        line(red(`[acp] couldn't select model ${model}: ${why}`))
      }
    }

    const turn = async (text: string) => {
      inTurn = true
      reply = ""
      // The terminal echoed the typed line and its Enter, so the cursor is at a line start.
      midLine = false
      stream = null
      void hook("UserPromptSubmit", { prompt: text.slice(0, 2000) })
      let stopReason = "error"
      try {
        const r = await conn.request("session/prompt", { sessionId: agentSession, prompt: [{ type: "text", text }] })
        stopReason = r?.stopReason ?? "end_turn"
        line(dim(`─ ${stopReason === "end_turn" ? "turn ended" : stopReason} ─`))
      } catch (e) {
        line(red(`✗ ${(e as Error).message}`))
      }
      inTurn = false
      // The turn's reply is its last message, as Claude Code's Stop hook gives it.
      void hook("Stop", { stop_reason: stopReason, ...(reply.trim() ? { last_assistant_message: reply.trim() } : {}) })
    }

    if (firstPrompt && !resumeId) {
      line(`${cyan("› ")}${firstPrompt}`)
      await turn(firstPrompt)
    }
    for (;;) {
      out(green("› "))
      const text = await nextInput()
      await turn(text)
    }
  } catch (e) {
    line(red(`[acp] ${(e as Error).message}`))
    conn.kill()
    return 1
  }
}
