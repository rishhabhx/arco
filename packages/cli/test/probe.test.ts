/**
 * asking accounts' agents about their accounts, end to end through the daemon, with stand-ins for Claude Code
 * (stream-json: initialize, get_usage) and Codex (app-server: account/read, account/rateLimits/read, model/list): each
 * account's email, plan, limit windows with their resets, and models; the
 * probed limits are an account's limits where its sessions' records have none (Claude Code's never do); an account
 * asked again too soon keeps its last answer.
 */
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test"
import path from "node:path"
import os from "node:os"
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs"
import { removeWhenFree } from "../../core/test/support/cleanup.ts"
import { claudeLimits, codexLimits } from "../../core/src/accounts/probe.ts"
import { cli, installFake, isolatedEnv } from "./harness.ts"

const tmp = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "arco-probe-")))
const fakeBin = path.join(tmp, "bin")
const claudeDir = path.join(tmp, "claude")
const codexDir = path.join(tmp, "codex")
const canRun = Boolean(Bun.which("node"))
const env = isolatedEnv(tmp, "probe", {
  bin: fakeBin,
  extra: { CLAUDE_CONFIG_DIR: claudeDir, CODEX_HOME: codexDir, ARCO_PROBE: "1" },
})
const { run, arco } = cli(env, () => tmp)

async function client() {
  const { ArcoClient } = await import("@arco/core")
  Object.assign(process.env, { ARCO_HOME: env.ARCO_HOME, ARCO_SOCKET: env.ARCO_SOCKET })
  return ArcoClient.connect({ autostart: false })
}

beforeAll(() => {
  installFake(fakeBin, "claude", "fake-claude.cjs")
  installFake(fakeBin, "codex", "fake-codex.cjs")
  mkdirSync(claudeDir, { recursive: true })
  mkdirSync(codexDir, { recursive: true })
  writeFileSync(path.join(claudeDir, "fake-login.json"), JSON.stringify({ email: "me@example.com" }))
  writeFileSync(path.join(claudeDir, "fake-usage.json"), JSON.stringify({ five: 61, week: 7 }))
  writeFileSync(path.join(codexDir, "fake-login.json"), JSON.stringify({ email: "me@example.org" }))
})
afterAll(async () => {
  await run("daemon", "stop")
  await Bun.sleep(500)
  await removeWhenFree(tmp)
}, 30000)
setDefaultTimeout(60_000)

test("limit windows and models, from what each agent answers", () => {
  const at = "2026-12-07T19:40:00.153174+00:00"
  expect(
    claudeLimits({
      five_hour: { utilization: 14, utilization_precise: 13.9, resets_at: at },
      seven_day: { utilization: 8, resets_at: null },
      seven_day_opus: null,
    }),
  ).toEqual([
    { name: "5h", usedPercent: 13.9, windowMinutes: 300, resetsAt: Date.parse(at) },
    { name: "weekly", usedPercent: 8, windowMinutes: 10080, resetsAt: null },
  ])
  expect(claudeLimits({ five_hour: null })).toBeNull()
  // Codex says its resets in seconds.
  expect(
    codexLimits({ primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1796672846 }, secondary: null }),
  ).toEqual([{ name: "5h", usedPercent: 25, windowMinutes: 300, resetsAt: 1796672846000 }])
})

test.skipIf(!canRun)("each account's email, plan, limits and models, as its agent says them", async () => {
  await arco("account", "ls") // starts the daemon
  const c = await client()
  try {
    const probes: Record<string, any> = await c.request("account.probes", { refresh: true })
    const claude = probes["claude:default"]
    expect(claude).toMatchObject({ email: "me@example.com", plan: "max", source: "claude get_usage", error: null })
    expect(claude.limits.map((l: any) => [l.name, l.usedPercent])).toEqual([
      ["5h", 61],
      ["weekly", 7],
    ])
    expect(claude.limits[0].resetsAt).toBeGreaterThan(Date.now())
    expect(claude.models.map((m: any) => m.id)).toEqual(["default", "haiku"])
    expect(claude.models[1]).toMatchObject({ label: "Haiku", efforts: ["low", "high"], isDefault: false })

    const codex = probes["codex:default"]
    expect(codex).toMatchObject({ email: "me@example.org", plan: "plus", source: "codex app-server", error: null })
    expect(codex.limits.map((l: any) => [l.name, l.usedPercent])).toEqual([
      ["5h", 20],
      ["weekly", 40],
    ])
    // a model hidden from the picker stays hidden.
    expect(codex.models.map((m: any) => m.id)).toEqual(["gpt-stand-in"])

    // the account's limits are known now, though no session on it reported any.
    const overview: any[] = await c.request("account.overview")
    expect(overview.find((a) => a.id === "claude:default")?.limit).toMatchObject({ usedPercent: 61, source: "probe" })
  } finally {
    c.close()
  }
})

test.skipIf(!canRun)("an account asked again too soon keeps its last answer", async () => {
  const c = await client()
  try {
    const { rmSync } = await import("node:fs")
    rmSync(path.join(claudeDir, "fake-login.json"))
    // asked again at once is too soon: the last answer stands.
    const soon: Record<string, any> = await c.request("account.probes", { refresh: true })
    expect(soon["claude:default"].email).toBe("me@example.com")
  } finally {
    c.close()
  }
})
