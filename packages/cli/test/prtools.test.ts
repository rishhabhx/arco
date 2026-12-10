/**
 * a session's pull request, for its agent and from the command line, with a stand-in gh (fake-gh.cjs) answering from
 * a file: how it stands, the logs of its failed GitHub Actions jobs, running them again, bringing the base in, and
 * merging only at the head the agent looked at (refused, with nothing merged, once something was pushed since).
 */
import { afterAll, beforeAll, expect, test } from "bun:test"
import path from "node:path"
import os from "node:os"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { removeWhenFree } from "../../core/test/support/cleanup.ts"
import { MAIN, installFake, isolatedEnv } from "./harness.ts"

const tmp = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "arco-prtools-")))
const repo = path.join(tmp, "proj")
const fakeBin = path.join(tmp, "bin")
const ghState = path.join(tmp, "gh.json")
const win = process.platform === "win32"
const canRun = Boolean(Bun.which("node")) && (!win || Boolean(Bun.which("bash")))
// arco's own watching of the pull request stays out of the way.
const env = isolatedEnv(tmp, "prtools", { bin: fakeBin, extra: { FAKE_GH_STATE: ghState, ARCO_PR_POLL_MS: "3600000" } })

async function run(...args: string[]) {
  const p = Bun.spawn([process.execPath, MAIN, ...args, "--json"], { env, cwd: repo, stdout: "pipe", stderr: "pipe" })
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  return { code, out: out.trim() ? JSON.parse(out) : null, err: err.trim() }
}
async function arco(...args: string[]) {
  const r = await run(...args)
  if (r.code !== 0) throw new Error(`arco ${args.join(" ")} exited ${r.code}: ${r.err}`)
  return r.out
}
const git = (cwd: string, ...a: string[]) => Bun.spawnSync(["git", ...a], { cwd, stdout: "pipe" })
const gh = () => JSON.parse(readFileSync(ghState, "utf8"))
const setGh = (s: unknown) => writeFileSync(ghState, JSON.stringify(s))
const calls = (): string[][] =>
  existsSync(`${ghState}.calls`)
    ? readFileSync(`${ghState}.calls`, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : []

/** `arco mcp` as an agent arco started runs it: the session's own tools. */
function mcp(sessionId: string) {
  const p = Bun.spawn([process.execPath, MAIN, "mcp"], {
    env: { ...env, ARCO_SESSION_ID: sessionId },
    cwd: repo,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  })
  let buf = ""
  const waiting = new Map<number, (m: any) => void>()
  void (async () => {
    const dec = new TextDecoder()
    for await (const chunk of p.stdout as any) {
      buf += dec.decode(chunk, { stream: true })
      let nl: number
      while ((nl = buf.indexOf("\n")) >= 0) {
        const m = JSON.parse(buf.slice(0, nl))
        buf = buf.slice(nl + 1)
        if (typeof m.id === "number") waiting.get(m.id)?.(m)
      }
    }
  })()
  let next = 1
  const call = (method: string, params: unknown = {}) =>
    new Promise<any>((resolve) => {
      const id = next++
      waiting.set(id, resolve)
      p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n")
      p.stdin.flush()
    })
  const tool = async (name: string, args: unknown = {}) => {
    const r = await call("tools/call", { name, arguments: args })
    return { text: r.result.content[0].text as string, isError: r.result.isError as boolean }
  }
  return { call, tool, close: () => p.stdin.end(), exited: p.exited }
}

beforeAll(() => {
  mkdirSync(repo, { recursive: true })
  git(repo, "init", "-q", "-b", "main")
  git(repo, "config", "user.email", "t@example.com")
  git(repo, "config", "user.name", "t")
  writeFileSync(path.join(repo, "a.txt"), "a\n")
  git(repo, "add", "-A")
  git(repo, "commit", "-qm", "init")
  mkdirSync(fakeBin, { recursive: true })
  installFake(fakeBin, "claude", "fake-claude.cjs")
  installFake(fakeBin, "gh", "fake-gh.cjs")
  setGh({})
})

afterAll(async () => {
  await run("daemon", "stop")
  await Bun.sleep(500)
  await removeWhenFree(tmp)
}, 30000)

test.skipIf(!canRun)(
  "an agent reads its pull request and its failed checks' logs, runs them again, brings the base in, and merges only the head it saw",
  async () => {
    const s = (await arco("new", "--agent", "claude", "make the change")).session
    expect(s.branch).toBeTruthy()
    setGh({
      prs: {
        [s.branch]: {
          number: 7,
          url: "https://github.com/o/r/pull/7",
          title: "the change",
          state: "OPEN",
          isDraft: false,
          mergeable: "MERGEABLE",
          mergeStateStatus: "UNSTABLE",
          headRefOid: "aaa111",
          headRefName: s.branch,
          baseRefName: "main",
          reviewDecision: "APPROVED",
          autoMergeRequest: null,
          statusCheckRollup: [
            {
              __typename: "CheckRun",
              name: "test (ubuntu)",
              status: "COMPLETED",
              conclusion: "FAILURE",
              detailsUrl: "https://github.com/o/r/actions/runs/11/job/22",
            },
            {
              __typename: "CheckRun",
              name: "lint",
              status: "COMPLETED",
              conclusion: "SUCCESS",
              detailsUrl: "https://github.com/o/r/actions/runs/11/job/23",
            },
            {
              __typename: "StatusContext",
              context: "external-ci",
              state: "FAILURE",
              targetUrl: "https://ci.example/1",
            },
          ],
        },
      },
      logs: { "11/22": "test (ubuntu)\tRun tests\tsetting up\ntest (ubuntu)\tRun tests\tError: expected 2, got 3" },
    })

    // from the command line.
    const st = await arco("pr", "status", s.id)
    expect(st).toMatchObject({ number: 7, head: "aaa111", base: "main", review: "APPROVED" })
    expect(st.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "test (ubuntu)", state: "failed", runId: "11", jobId: "22" }),
        expect.objectContaining({ name: "external-ci", state: "failed", runId: null }),
      ]),
    )
    const logs = await arco("pr", "logs", s.id)
    expect(logs.logs.find((l: any) => l.check === "test (ubuntu)").log).toContain("Error: expected 2, got 3")
    expect(logs.logs.find((l: any) => l.check === "external-ci")).toMatchObject({
      log: null,
      url: "https://ci.example/1",
    })
    expect(calls()).toContainEqual(["run", "view", "11", "--log-failed", "--job", "22"])
    const rerun = await arco("pr", "rerun", s.id)
    expect(rerun).toMatchObject({ runs: ["11"], skipped: ["external-ci"] })
    expect(calls()).toContainEqual(["run", "rerun", "11", "--failed"])

    // its agent, through its own tools.
    const m = mcp(s.id)
    const tools = (await m.call("tools/list")).result.tools.map((t: any) => t.name)
    expect(tools).toEqual(expect.arrayContaining(["pr_status", "ci_logs", "ci_rerun", "pr_update_branch", "pr_merge"]))

    // the update brings the base in, and the head it saw before is no longer the one there.
    const upd = await m.tool("pr_update_branch", { rebase: true })
    expect(upd.isError).toBe(false)
    expect(calls()).toContainEqual(["pr", "update-branch", "7", "--rebase"])
    expect(gh().prs[s.branch].headRefOid).toBe("aaa111-updated")

    // something is pushed after it looked: refused, and gh is never asked to merge.
    const before = calls().length
    const st2 = gh()
    st2.prs[s.branch].headRefOid = "bbb222"
    setGh(st2)
    const moved = await m.tool("pr_merge")
    expect(moved.isError).toBe(true)
    expect(moved.text).toContain("changed since you looked")
    expect(
      calls()
        .slice(before)
        .some((c) => c[0] === "pr" && c[1] === "merge"),
    ).toBe(false)

    // it looks again, then merges that head.
    const look = await m.tool("pr_status")
    expect(look.text).toContain("#7")
    expect(look.text).toContain("✗ test (ubuntu)")
    const merged = await m.tool("pr_merge")
    expect(merged.isError).toBe(false)
    expect(merged.text).toContain("Merged #7 into main (squash)")
    expect(calls()).toContainEqual(["pr", "merge", "7", "--squash", "--match-head-commit", "bbb222"])
    expect(gh().prs[s.branch].state).toBe("MERGED")
    m.close()
    await m.exited

    // the logs of a check that isn't there.
    const none = await run("pr", "logs", s.id, "--job", "nope")
    expect(none.code).toBe(1)
    expect(none.err).toContain("not_found")
  },
  90000,
)

test.skipIf(!canRun)(
  "no pull request yet, or a merge asked for before looking at it, is refused",
  async () => {
    const s = (await arco("new", "--agent", "claude", "another change")).session
    const none = await run("pr", "status", s.id)
    expect(none.code).toBe(1)
    expect(none.err).toContain("no_pr")
    // not on GitHub at all: said plainly.
    setGh({ noRemote: true })
    const off = await run("pr", "status", s.id)
    expect(off.err).toContain("no_github_remote")
    expect(off.err).not.toContain("gh pr view failed")
    const m = mcp(s.id)
    setGh({
      prs: {
        [s.branch]: {
          number: 8,
          url: "u",
          title: "t",
          state: "OPEN",
          headRefOid: "ccc",
          headRefName: s.branch,
          baseRefName: "main",
          statusCheckRollup: [],
        },
      },
    })
    const first = await m.tool("pr_merge")
    expect(first.isError).toBe(true)
    expect(first.text).toContain("Look at the pull request first")
    const auto = await m.tool("pr_status").then(() => m.tool("pr_merge", { auto: true, method: "merge" }))
    expect(auto.text).toContain("once its required checks pass")
    expect(calls()).toContainEqual(["pr", "merge", "8", "--merge", "--match-head-commit", "ccc", "--auto"])
    m.close()
    await m.exited
  },
  60000,
)
