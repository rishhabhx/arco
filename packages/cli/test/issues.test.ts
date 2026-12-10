/** a project's GitHub issues through gh (a stand-in, fake-gh.cjs): listed by state and search, one read in full. */
import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { removeWhenFree } from "../../core/test/support/cleanup.ts"
import { installFake } from "./harness.ts"

const tmp = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "arco-issues-")))
const bin = path.join(tmp, "bin")
const state = path.join(tmp, "gh.json")
const canRun = Boolean(Bun.which("node"))
installFake(bin, "gh", "fake-gh.cjs")

afterAll(() => removeWhenFree(tmp))

/** runs the issue functions in a process that starts with the stand-in gh first on its PATH. */
async function inChild(code: string): Promise<any> {
  const p = Bun.spawn(
    [
      process.execPath,
      "-e",
      `import * as I from ${JSON.stringify(path.join(import.meta.dir, "../../core/src/daemon/issues.ts"))}
       const cwd = ${JSON.stringify(tmp)}
       const out = await (async () => { ${code} })().catch((e) => ({ error: e.reason ?? e.message }))
       console.log(JSON.stringify(out))`,
    ],
    {
      env: {
        // Windows spells it Path: one key, or the child may read the other.
        ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== "PATH")),
        PATH: `${bin}${path.delimiter}${process.env.PATH ?? process.env.Path ?? ""}`,
        FAKE_GH_STATE: state,
        ARCO_FRESH_PATH: "0",
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  if (!out.trim()) throw new Error(err)
  return JSON.parse(out.trim().split("\n").pop()!)
}

const issue = (number: number, title: string, st = "OPEN", extra: object = {}) => ({
  number,
  title,
  state: st,
  labels: [{ name: "bug" }],
  author: { login: "ana" },
  comments: [],
  updatedAt: "2026-12-01T10:00:00Z",
  url: `https://github.com/o/r/issues/${number}`,
  body: "",
  ...extra,
})

test.skipIf(!canRun)("issues are listed by state and search, and one is read with its latest discussion", async () => {
  writeFileSync(
    state,
    JSON.stringify({
      issues: [
        issue(1, "Login fails on Safari", "OPEN", {
          body: "Steps: open the login page.",
          comments: [{ author: { login: "bo" }, body: "Also on iOS.", createdAt: "2026-12-02T10:00:00Z" }],
        }),
        issue(2, "Dark mode flicker"),
        issue(3, "Old crash", "CLOSED"),
      ],
    }),
  )
  const open = await inChild("return I.listIssues(cwd)")
  if (!Array.isArray(open)) throw new Error(`listIssues answered ${JSON.stringify(open)}`)
  expect(open.map((i: any) => i.number)).toEqual([1, 2])
  expect(open[0]).toMatchObject({ state: "open", labels: ["bug"], author: "ana", comments: 1 })
  expect(open[0].updatedAt).toBe(Date.parse("2026-12-01T10:00:00Z"))
  expect((await inChild('return I.listIssues(cwd, { state: "closed" })')).map((i: any) => i.number)).toEqual([3])
  expect((await inChild('return I.listIssues(cwd, { search: "dark" })')).map((i: any) => i.number)).toEqual([2])

  const one = await inChild("const i = await I.getIssue(cwd, 1); return { ...i, prompt: I.issuePrompt(i) }")
  expect(one.thread).toEqual([{ author: "bo", body: "Also on iOS.", at: Date.parse("2026-12-02T10:00:00Z") }])
  expect(one.prompt).toContain("Work on GitHub issue #1: Login fails on Safari")
  expect(one.prompt).toContain("Steps: open the login page.")
  expect(one.prompt).toContain("bo:\nAlso on iOS.")

  expect(await inChild("return I.getIssue(cwd, 99)")).toEqual({ error: "not_found" })
  expect(await inChild("return I.getIssue(cwd, 0)")).toEqual({ error: "invalid_arguments" })

  // a repository that isn't on GitHub says so in plain words, not in gh's.
  writeFileSync(state, JSON.stringify({ noRemote: true }))
  expect(await inChild("return I.listIssues(cwd)")).toEqual({ error: "no_github_remote" })
})
