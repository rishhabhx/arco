/**
 * a checkout's snapshot (git.snapshot, through a temporary index) while a file in it can't be read: another program
 * holding it (an editor or formatter writing it, an antivirus scanning it). the rest of the changes are still
 * snapshotted, and the file held keeps the version git had of it.
 */
import { afterAll, expect, test } from "bun:test"
import path from "node:path"
import os from "node:os"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import * as G from "../src/git/git.ts"

const tmp = mkdtempSync(path.join(os.tmpdir(), "arco-gitsnap-"))
const win = process.platform === "win32"
const git = (...a: string[]) => Bun.spawnSync(["git", ...a], { cwd: tmp, stdout: "pipe", stderr: "pipe" })

/** a file nobody may read: no permissions (POSIX), or a denied read for this user (Windows). */
function unreadable(file: string, on: boolean) {
  if (!win) return chmodSync(file, on ? 0o000 : 0o644)
  const who = process.env.USERNAME ?? ""
  Bun.spawnSync(["icacls", file, on ? "/deny" : "/remove:d", on ? `${who}:(R)` : who], {
    stdout: "ignore",
    stderr: "ignore",
    windowsHide: true,
  })
}

afterAll(() => {
  unreadable(path.join(tmp, "held.txt"), false)
  rmSync(tmp, { recursive: true, force: true })
})

// root reads any file, whatever its permissions: there's nothing to hold then.
const root = !win && process.getuid?.() === 0

test.skipIf(root)(
  "a file that can't be read doesn't stop the snapshot; the rest of the changes are in it",
  async () => {
    git("init", "-q", "-b", "main")
    git("config", "user.email", "t@example.com")
    git("config", "user.name", "t")
    writeFileSync(path.join(tmp, "a.txt"), "a\n")
    writeFileSync(path.join(tmp, "held.txt"), "before\n")
    git("add", "-A")
    git("commit", "-qm", "init")

    writeFileSync(path.join(tmp, "a.txt"), "a changed\n")
    writeFileSync(path.join(tmp, "new.txt"), "new\n")
    writeFileSync(path.join(tmp, "held.txt"), "after\n")
    unreadable(path.join(tmp, "held.txt"), true)

    const snap = await G.snapshot(tmp)
    const files = await G.changedFiles(tmp, snap.head!, snap.commit)
    expect(files.map((f) => f.path).sort()).toEqual(["a.txt", "new.txt"])
    expect(snap.held).toEqual(["held.txt"])
  },
  30000,
)
