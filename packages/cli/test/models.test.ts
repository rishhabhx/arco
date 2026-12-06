/** arco's model list: the one it was built with, or a newer one fetched (here from a local server). */
import { afterAll, expect, test } from "bun:test"
import path from "node:path"
import os from "node:os"
import { mkdtempSync, rmSync } from "node:fs"
import { checkManifest } from "../../core/src/manifest.ts"
import bundled from "../../../assets/models.json" with { type: "json" }

const MAIN = path.resolve(import.meta.dir, "../src/main.ts")
const tmp = mkdtempSync(path.join(os.tmpdir(), "arco-models-"))
let served: unknown = null
const server = Bun.serve({
  port: 0,
  fetch: () => (served === null ? new Response("gone", { status: 404 }) : Response.json(served)),
})
// No agents on PATH: Claude's models come from the list alone.
const env = {
  ...process.env,
  ARCO_HOME: path.join(tmp, "home"),
  ARCO_MODELS_URL: `http://localhost:${server.port}/models.json`,
  PATH: path.join(tmp, "empty"),
  Path: path.join(tmp, "empty"),
}

async function arco(...args: string[]) {
  const p = Bun.spawn([process.execPath, MAIN, ...args, "--json"], { env, stdout: "pipe", stderr: "pipe" })
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  return { code, out: out.trim() ? JSON.parse(out) : null, err }
}

afterAll(() => {
  server.stop(true)
  rmSync(tmp, { recursive: true, force: true })
})

test("the bundled list is a valid one, with Claude Code's aliases", () => {
  const m = checkManifest(bundled)!
  expect(m.agents.claude!.models!.map((x) => x.id)).toEqual(expect.arrayContaining(["opus", "sonnet", "haiku"]))
  expect(checkManifest({ updatedAt: "soon", agents: {} })).toBeNull()
  expect(
    checkManifest({ updatedAt: "2026-12-06T00:00:00Z", agents: { claude: { models: [{ id: "a b; rm" }] } } }),
  ).toBeNull()
})

test("a newer list is fetched and used; an older one isn't", async () => {
  const before = await arco("settings", "models", "claude")
  expect(before.out.models.models.map((x: any) => x.id)).not.toContain("mythos")

  served = {
    ...bundled,
    updatedAt: "2030-01-01T00:00:00Z",
    agents: {
      ...bundled.agents,
      claude: {
        ...bundled.agents.claude,
        models: [...bundled.agents.claude.models, { id: "mythos", label: "Mythos" }],
      },
    },
  }
  const r = await arco("settings", "models", "--refresh")
  expect(r.out).toMatchObject({ changed: true, updatedAt: "2030-01-01T00:00:00Z" })
  const after = await arco("settings", "models", "claude")
  expect(after.out.models.models.map((x: any) => x.id)).toContain("mythos")

  served = { ...bundled, updatedAt: "2026-01-01T00:00:00Z" }
  expect((await arco("settings", "models", "--refresh")).out).toMatchObject({
    changed: false,
    updatedAt: "2030-01-01T00:00:00Z",
  })

  served = { nonsense: true }
  const bad = await arco("settings", "models", "--refresh")
  expect(bad.code).toBe(1)
  expect(bad.err).toContain("isn't a model manifest")
}, 30000)
