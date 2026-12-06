/**
 * Gateway accounts end to end: Claude Code, Codex and OpenCode accounts that run their models
 * through Vercel AI Gateway or OpenRouter with an API key. A stand-in gateway (in this process)
 * answers the key checks; stand-in agents (fake-launch.cjs) say how they were started. Keys are kept
 * in files here (ARCO_KEYSTORE=file), so the test never touches the system's credential store.
 */
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test"
import path from "node:path"
import os from "node:os"
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { carryConversation, codexProviderOf, resolveAccount } from "../../core/src/accounts.ts"
import type { AccountInfo } from "../../core/src/types.ts"
import { removeWhenFree } from "../../core/test/support/cleanup.ts"
import { envWithBin } from "./env.ts"

const MAIN = path.resolve(import.meta.dir, "../src/main.ts")
const tmp = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "arco-gateways-")))
const proj = path.join(tmp, "proj")
const fakeBin = path.join(tmp, "bin")
const home = path.join(tmp, "home")
const launches = path.join(tmp, "launches.jsonl")
const win = process.platform === "win32"
const canRun = Boolean(Bun.which("node"))

const KEYS = { vercel: "vck_good_0123456789", openrouter: "sk-or-v1-good-0123456789" }

// The gateways' key checks: Vercel's GET /v1/credits and OpenRouter's GET /api/v1/key.
const gateway = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(req) {
    const url = new URL(req.url)
    const auth = req.headers.get("authorization")
    if (url.pathname === "/v1/credits") {
      if (auth !== `Bearer ${KEYS.vercel}`)
        return Response.json({ error: { message: "Invalid API key", type: "authentication_error" } }, { status: 401 })
      return Response.json({ balance: "12.5", token_pass: null, total_used: "1.00" })
    }
    if (url.pathname === "/api/v1/key") {
      if (auth !== `Bearer ${KEYS.openrouter}`)
        return Response.json({ error: { message: "No auth credentials found", code: 401 } }, { status: 401 })
      return Response.json({
        data: {
          label: "sk-or-v1-goo...789",
          limit: 20,
          limit_remaining: 7.5,
          limit_reset: "monthly",
          usage: 12.5,
          is_free_tier: false,
        },
      })
    }
    return new Response("not found", { status: 404 })
  },
})
const origin = `http://127.0.0.1:${gateway.port}`

const env: Record<string, string> = {
  ...envWithBin(fakeBin),
  ARCO_HOME: home,
  // Skills of the machine's own stay out of it (Claude launches link them).
  ARCO_AGENTS_DIR: path.join(home, "agents"),
  ARCO_GEMINI_HOME: path.join(tmp, "gemini"),
  ARCO_SOCKET: win ? `\\\\.\\pipe\\arco-gateways-${process.pid}` : path.join(tmp, "s.sock"),
  ARCO_SELF: JSON.stringify([process.execPath, MAIN]),
  ARCO_WATCH: "0",
  ARCO_KEYSTORE: "file",
  ARCO_GATEWAY_ORIGIN_VERCEL: origin,
  ARCO_GATEWAY_ORIGIN_OPENROUTER: origin,
  CLAUDE_CONFIG_DIR: path.join(tmp, "claude"),
  CODEX_HOME: path.join(tmp, "codex"),
  GROK_HOME: path.join(tmp, "grok"),
  // A key of the user's own in the daemon's environment must not reach a gateway account's Claude.
  ANTHROPIC_API_KEY: "sk-ant-users-own-key",
  FAKE_LAUNCH_LOG: launches,
}

async function run(args: string[], input?: string) {
  const p = Bun.spawn([process.execPath, MAIN, ...args, "--json"], {
    env,
    cwd: proj,
    stdin: input === undefined ? "ignore" : "pipe",
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  })
  if (input !== undefined) {
    p.stdin!.write(input)
    p.stdin!.end()
  }
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  return {
    code,
    raw: out + err,
    out: out.trim() ? JSON.parse(out) : null,
    err: err.trim() ? JSON.parse(err.trim().split("\n").pop()!) : null,
  }
}
async function arco(...args: string[]) {
  const r = await run(args)
  if (r.code !== 0) throw new Error(`arco ${args.join(" ")} exited ${r.code}: ${JSON.stringify(r.err)}`)
  return r.out
}
async function waitFor<T>(
  what: string,
  fn: () => T | undefined | null | false | Promise<T | undefined | null | false>,
  ms = 20000,
): Promise<T> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const v = await fn()
    if (v) return v
    await Bun.sleep(200)
  }
  throw new Error(`timed out waiting for ${what}`)
}
const launched = (session: string) =>
  waitFor(`${session}'s launch`, () => {
    if (!existsSync(launches)) return null
    return readFileSync(launches, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l))
      .find((l) => l.session === session)
  })

beforeAll(() => {
  mkdirSync(proj, { recursive: true })
  mkdirSync(fakeBin, { recursive: true })
  for (const agent of ["claude", "codex", "opencode"]) {
    const script = path.join(fakeBin, `fake-launch-${agent}.cjs`)
    copyFileSync(path.join(import.meta.dir, "fakes", "fake-launch.cjs"), script)
    if (win)
      writeFileSync(path.join(fakeBin, `${agent}.cmd`), `@ECHO off\r\nnode "%dp0%\\fake-launch-${agent}.cjs" %*\r\n`)
    else {
      writeFileSync(path.join(fakeBin, agent), `#!/bin/sh\nexec node "${script}" "$@"\n`)
      chmodSync(path.join(fakeBin, agent), 0o755)
    }
  }
})

afterAll(async () => {
  await run(["daemon", "stop"])
  gateway.stop(true)
  await Bun.sleep(500)
  await removeWhenFree(tmp)
}, 30000)

setDefaultTimeout(60_000)

let claudeGw: AccountInfo

test.skipIf(!canRun)(
  "a gateway account keeps a key the gateway takes, never shows it, and refuses one it doesn't",
  async () => {
    claudeGw = (await arco("account", "add", "claude", "--gateway", "vercel")).account
    expect(claudeGw).toMatchObject({ id: "claude:vercel", provider: "claude", gateway: "vercel" })
    expect(existsSync(claudeGw.profileDir!)).toBe(true)

    // Nothing runs on it, and nobody signs it in, until it has a key.
    const early = await run(["new", "--agent", "claude", "--account", "claude:vercel", "look around"])
    expect(early.code).toBe(1)
    expect(early.err).toMatchObject({ reason: "no_key", next: "arco account key claude:vercel" })
    const login = await run(["account", "login", "claude:vercel"])
    expect(login.err).toMatchObject({ reason: "uses_key", next: "arco account key claude:vercel" })
    expect(
      (await arco("account", "ls", "--refresh")).accounts.find((a: any) => a.id === "claude:vercel").status,
    ).toMatchObject({ signedIn: false, source: "no Vercel AI Gateway key yet" })

    // A key the gateway refuses isn't kept.
    const bad = await run(["account", "key", "claude:vercel"], "vck_wrong_key\n")
    expect(bad.code).toBe(1)
    expect(bad.err).toMatchObject({ reason: "key_refused", next: "arco account key claude:vercel" })
    expect(existsSync(path.join(claudeGw.profileDir!, "gateway-key"))).toBe(false)

    const good = await run(["account", "key", "claude:vercel"], `${KEYS.vercel}\n`)
    expect(good.code).toBe(0)
    expect(good.out).toMatchObject({
      id: "claude:vercel",
      store: "file",
      status: { signedIn: true, method: "Vercel AI Gateway key", plan: "$12.50 credit" },
    })
    expect(good.raw).not.toContain(KEYS.vercel)
    const file = path.join(claudeGw.profileDir!, "gateway-key")
    expect(readFileSync(file, "utf8")).toBe(KEYS.vercel)
    if (!win) expect(statSync(file).mode & 0o777).toBe(0o600)

    const ls = await run(["account", "ls", "--refresh"])
    expect(ls.raw).not.toContain(KEYS.vercel)
    expect(ls.out.accounts.find((a: any) => a.id === "claude:vercel").status).toMatchObject({
      signedIn: true,
      plan: "$12.50 credit",
    })
    const doctor = await arco("doctor")
    expect(JSON.stringify(doctor)).not.toContain(KEYS.vercel)
  },
)

test.skipIf(!canRun)("each agent is pointed at its gateway with the key, and only through it", async () => {
  if (!claudeGw) throw new Error("needs the claude gateway account")
  // Claude Code: the gateway's Anthropic endpoint, the key as its token, the user's own key emptied.
  const c = (
    await arco("new", "--agent", "claude", "--account", "claude:vercel", "--title", "via vercel", "look around")
  ).session
  const cl = await launched(c.id)
  expect(cl.env).toMatchObject({
    ANTHROPIC_BASE_URL: `${origin}/claude-code`,
    ANTHROPIC_AUTH_TOKEN: KEYS.vercel,
    ANTHROPIC_API_KEY: "",
    CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: "1",
    CLAUDE_CONFIG_DIR: claudeGw.profileDir,
  })
  expect(cl.env.AI_GATEWAY_API_KEY).toBeNull()

  // Codex: the gateway as its model provider (Responses API), reading the key from the variable it names.
  const codexGw = (await arco("account", "add", "codex", "--gateway", "openrouter")).account
  expect((await run(["account", "key", "codex:openrouter"], KEYS.openrouter)).out.status).toMatchObject({
    signedIn: true,
    method: "OpenRouter key",
    plan: "$7.50 of $20.00 left (monthly)",
  })
  const x = (
    await arco(
      "new",
      "--agent",
      "codex",
      "--account",
      "codex:openrouter",
      "--model",
      "openai/gpt-5.4-mini",
      "--title",
      "via openrouter",
      "look around",
    )
  ).session
  const xl = await launched(x.id)
  expect(xl.args).toContain(`model_provider="openrouter"`)
  expect(xl.args).toContain(
    `model_providers.openrouter={ name = "OpenRouter", base_url = "${origin}/api/v1", env_key = "OPENROUTER_API_KEY", wire_api = "responses" }`,
  )
  expect(xl.args.slice(xl.args.indexOf("-m"), xl.args.indexOf("-m") + 2)).toEqual(["-m", "openai/gpt-5.4-mini"])
  expect(xl.env).toMatchObject({
    OPENROUTER_API_KEY: KEYS.openrouter,
    CODEX_HOME: codexGw.profileDir,
    ANTHROPIC_AUTH_TOKEN: null,
  })

  // OpenCode: its own provider for the gateway, the model named under it.
  const ocGw = (await arco("account", "add", "opencode", "gw", "--gateway", "vercel")).account
  expect(ocGw.id).toBe("opencode:gw")
  await run(["account", "key", "opencode:gw"], KEYS.vercel)
  const o = (
    await arco(
      "new",
      "--agent",
      "opencode",
      "--account",
      "opencode:gw",
      "--model",
      "anthropic/claude-haiku-5",
      "--title",
      "oc via vercel",
      "look around",
    )
  ).session
  const ol = await launched(o.id)
  expect(JSON.parse(ol.env.OPENCODE_CONFIG_CONTENT).model).toBe("vercel/anthropic/claude-haiku-5")
  expect(ol.env.AI_GATEWAY_API_KEY).toBe(KEYS.vercel)
  expect(ol.env.XDG_DATA_HOME).toBe(path.join(ocGw.profileDir!, "data"))

  // The normal login runs as before: no gateway, and the user's own key untouched.
  const plain = (await arco("new", "--agent", "claude", "--title", "plain", "look around")).session
  const pl = await launched(plain.id)
  expect(pl.env).toMatchObject({
    ANTHROPIC_BASE_URL: null,
    ANTHROPIC_AUTH_TOKEN: null,
    ANTHROPIC_API_KEY: "sk-ant-users-own-key",
  })
  for (const s of [c, x, o, plain]) await arco("stop", s.id)
})

test.skipIf(!canRun)("forgetting a key stops new agents on the account until it has one again", async () => {
  const r = await arco("account", "key", "claude:vercel", "--clear")
  expect(r.status).toMatchObject({ signedIn: false })
  expect(existsSync(path.join(claudeGw.profileDir!, "gateway-key"))).toBe(false)
  const again = await run(["new", "--agent", "claude", "--account", "claude:vercel", "look around"])
  expect(again.err?.reason).toBe("no_key")
  const doctor = await arco("doctor")
  expect(doctor.checks.find((c: any) => c.id === "account:claude:vercel")).toMatchObject({
    status: "warn",
    fix: "arco account key claude:vercel",
  })
  // Removing an account forgets its key too.
  await arco("account", "rm", "codex:openrouter")
  expect((await arco("account", "ls")).accounts.some((a: any) => a.id === "codex:openrouter")).toBe(false)
  // Gateways are for the agents that can be pointed at one.
  const agy = await run(["account", "add", "antigravity", "gw", "--gateway", "vercel"])
  expect(agy.err?.reason).toBe("unsupported")
  const unknown = await run(["account", "add", "claude", "x", "--gateway", "nowhere"])
  expect(unknown.err?.reason).toBe("invalid_arguments")
})

test("auto never picks a gateway account unless it is the default", () => {
  const acc = (id: string, isDefault: boolean, gateway: AccountInfo["gateway"] = null): AccountInfo => ({
    id,
    provider: "claude",
    label: id.split(":")[1]!,
    profileDir: isDefault ? null : `/p/${id}`,
    createdAt: 0,
    isDefault,
    gateway,
  })
  const list = [acc("claude:default", true), acc("claude:vercel", false, "vercel")]
  const store = { listAccounts: () => list } as any
  // The default is busy and the gateway account idle: auto still stays off the gateway.
  expect(resolveAccount(store, "claude", "auto", new Map([["claude:default", 3]]))?.id).toBe("claude:default")
  // Avoiding the default (a reviewer) leaves no free account but the default itself.
  expect(resolveAccount(store, "claude", "auto", new Map(), ["claude:default"])?.id).toBe("claude:default")
  // Named, it runs; made the default, auto takes it.
  expect(resolveAccount(store, "claude", "claude:vercel")?.id).toBe("claude:vercel")
  const gwDefault = [acc("claude:default", false), acc("claude:vercel", true, "vercel")]
  expect(resolveAccount({ listAccounts: () => gwDefault } as any, "claude", "auto")?.id).toBe("claude:vercel")
})

test("a Codex conversation moving onto a gateway account is copied as recorded with the gateway's provider", () => {
  // Codex won't resume a thread under another model provider than the one its rollout names.
  const from = path.join(tmp, "cx-from")
  const to = path.join(tmp, "cx-to")
  const id = "01a18c87-73ac-7a31-9cc0-0079a331d003"
  const rel = path.join("sessions", "2026", "10", "30", `rollout-2026-10-30T16-47-29-${id}.jsonl`)
  mkdirSync(path.dirname(path.join(from, rel)), { recursive: true })
  const lines = [
    { type: "session_meta", payload: { id, cwd: proj, model_provider: "openai" } },
    {
      type: "event_msg",
      payload: {
        type: "thread_settings_applied",
        thread_settings: { model: "gpt-5.4-mini", model_provider_id: "openai" },
      },
    },
    {
      type: "response_item",
      payload: { type: "message", role: "user", content: [{ type: "input_text", text: "about model_provider names" }] },
    },
  ]
  writeFileSync(path.join(from, rel), lines.map((l) => JSON.stringify(l)).join("\n") + "\n")
  const gw: AccountInfo = {
    id: "codex:vercel",
    provider: "codex",
    label: "vercel",
    profileDir: to,
    createdAt: 0,
    isDefault: false,
    gateway: "vercel",
  }
  const c = carryConversation({
    provider: "codex",
    source: path.join(from, rel),
    fromHome: from,
    toHome: to,
    codexProvider: codexProviderOf(gw),
  })
  const copied = readFileSync(c.file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l))
  expect(copied[0].payload.model_provider).toBe("vercel")
  expect(copied[1].payload.thread_settings.model_provider_id).toBe("vercel")
  // Everything else is as it was, and the original is untouched.
  expect(copied[2]).toEqual(lines[2])
  expect(c.to).toBe(statSync(c.file).size)
  expect(readFileSync(path.join(from, rel), "utf8")).toContain('"model_provider":"openai"')
  // An account without a gateway runs what its config.toml names, else openai.
  mkdirSync(path.join(tmp, "cx-plain"), { recursive: true })
  const plain: AccountInfo = { ...gw, id: "codex:plain", gateway: null, profileDir: path.join(tmp, "cx-plain") }
  expect(codexProviderOf(plain)).toBe("openai")
  writeFileSync(path.join(tmp, "cx-plain", "config.toml"), 'model_provider = "azure"\n')
  expect(codexProviderOf(plain)).toBe("azure")
})
