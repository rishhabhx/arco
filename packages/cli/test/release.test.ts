/**
 * releases: versions in semver order; how arco was installed, from where its executable is (so
 * `arco update` only updates through the installer that owns it); the npm launcher running this
 * platform's executable with its exit code; a standalone executable replaced from the registry
 * only when the download matches the registry's checksum; `arco update --check`; and the database
 * copied before a newer arco migrates it, refused by an older one.
 */
import { afterAll, beforeAll, expect, test } from "bun:test"
import path from "node:path"
import os from "node:os"
import http from "node:http"
import { createHash } from "node:crypto"
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { Database } from "bun:sqlite"
import { removeWhenFree } from "../../core/test/support/cleanup.ts"
import {
  compareVersions,
  currentTarget,
  exeName,
  installKind,
  managerOf,
  platformPackage,
} from "../../core/src/platform/release.ts"
import { cleanupMovedAside, replaceExecutable, untar, updateArco } from "../../core/src/platform/update.ts"
import { MIGRATIONS, Store } from "../../core/src/platform/store.ts"
import { VERSION } from "../../core/src/version.ts"
import { MAIN } from "./harness.ts"
const LAUNCHER = path.resolve(import.meta.dir, "../../../scripts/npm/arco.js")
const tmp = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "arco-release-")))
// downloads and moved-aside executables go in arco's home: this test's own.
const wasHome = process.env.ARCO_HOME
process.env.ARCO_HOME = path.join(tmp, "home")
afterAll(() => {
  if (wasHome === undefined) delete process.env.ARCO_HOME
  else process.env.ARCO_HOME = wasHome
  removeWhenFree(tmp)
})
const downloads = () => {
  const dir = path.join(tmp, "home", "downloads")
  return existsSync(dir) ? readdirSync(dir) : []
}

test("versions in semver order, prereleases before their release", () => {
  const sorted = ["1.10.0", "0.1.0", "0.2.0-next.2", "0.2.0", "0.2.0-next.10", "0.1.1", "1.9.0"].sort(compareVersions)
  expect(sorted).toEqual(["0.1.0", "0.1.1", "0.2.0-next.2", "0.2.0-next.10", "0.2.0", "1.9.0", "1.10.0"])
  expect(compareVersions("v1.2.3", "1.2.3")).toBe(0)
})

test("every crate is at arco's version in Cargo.lock, as `cargo build --locked` (the release) needs", () => {
  const repo = path.resolve(import.meta.dir, "../../..")
  const lock = readFileSync(path.join(repo, "Cargo.lock"), "utf8")
  const workspace = /\[workspace\.package\][^[]*?\nversion = "([^"]+)"/.exec(
    readFileSync(path.join(repo, "Cargo.toml"), "utf8"),
  )?.[1]
  expect(workspace).toBe(VERSION)
  const crates = readdirSync(path.join(repo, "crates")).filter((d) =>
    existsSync(path.join(repo, "crates", d, "Cargo.toml")),
  )
  expect(crates.length).toBeGreaterThan(0)
  for (const dir of crates) {
    const name = /^name = "([^"]+)"/m.exec(readFileSync(path.join(repo, "crates", dir, "Cargo.toml"), "utf8"))![1]
    const locked = new RegExp(`^name = "${name}"\\nversion = "([^"]+)"`, "m").exec(lock)?.[1]
    expect({ name, version: locked }).toEqual({ name, version: VERSION })
  }
})

test("how arco was installed, from where its executable is", () => {
  const kind = (p: string, root: string | null = null) => installKind(p, true, root)
  const win = "C:/Users/me/AppData/Roaming/npm/node_modules/arcocode/node_modules/@arcocode/win32-x64/bin/arco.exe"
  expect(kind(win)).toBe("npm")
  expect(
    kind("/home/me/.nvm/versions/node/v22.1.0/lib/node_modules/arcocode/node_modules/@arcocode/linux-x64/bin/arco"),
  ).toBe("npm")
  expect(kind("/home/me/.bun/install/global/node_modules/@arcocode/linux-x64/bin/arco")).toBe("bun")
  expect(
    kind(
      "/Users/me/Library/pnpm/global/5/node_modules/.pnpm/@arcocode+darwin-arm64@1.0.0/node_modules/@arcocode/darwin-arm64/bin/arco",
    ),
  ).toBe("pnpm")
  expect(kind("C:/Users/me/AppData/Local/Yarn/Data/global/node_modules/@arcocode/win32-x64/bin/arco.exe")).toBe("yarn")
  // a project's own pnpm or npm folder is the project's, whatever the package manager.
  expect(kind("/work/app/node_modules/.pnpm/@arcocode+linux-x64@1.0.0/node_modules/@arcocode/linux-x64/bin/arco")).toBe(
    "project",
  )
  expect(kind("/work/app/node_modules/@arcocode/linux-x64/bin/arco")).toBe("project")
  expect(kind(win, "C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules")).toBe("npm")
  expect(kind("/work/lib/node_modules/@arcocode/linux-x64/bin/arco", "/usr/local/lib/node_modules")).toBe("project")
  // one-off runs, other package managers, single executables, a checkout.
  expect(kind("C:/Users/me/AppData/Local/npm-cache/_npx/1a2b/node_modules/@arcocode/win32-x64/bin/arco.exe")).toBe(
    "npx",
  )
  expect(kind("/home/me/.bun/install/cache/@arcocode/linux-x64@1.0.0@@@1/bin/arco")).toBe("npx")
  expect(kind("/opt/homebrew/Cellar/arco/1.0.0/bin/arco")).toBe("managed")
  expect(kind("C:/Users/me/scoop/apps/arco/current/arco.exe")).toBe("managed")
  expect(kind("C:/Users/me/AppData/Local/Microsoft/WinGet/Packages/rishhabhx.arcocode_x/arco.exe")).toBe("managed")
  // a distribution's package (the AUR's arcocode-bin) and Nix own theirs; the install scripts' ~/.local/bin is arco's.
  expect(kind("/usr/bin/arco")).toBe("managed")
  expect(kind("/nix/store/abc-arcocode-1.0.0/bin/arco")).toBe("managed")
  expect(kind("/usr/local/bin/arco")).toBe("standalone")
  expect(kind("/home/me/.local/bin/arco")).toBe("standalone")
  // each says how to update through it.
  expect(managerOf("/opt/homebrew/Cellar/arcocode/1.0.0/bin/arco")).toEqual({
    name: "Homebrew",
    command: "brew upgrade arcocode",
  })
  expect(managerOf("C:\\Users\\me\\scoop\\apps\\arcocode\\current\\arco.exe")?.command).toBe("scoop update arcocode")
  expect(managerOf("C:/Users/me/AppData/Local/Microsoft/WinGet/Links/arco.exe")?.command).toBe(
    "winget upgrade rishhabhx.arcocode",
  )
  expect(managerOf("/usr/bin/arco")?.command).toBeNull()
  expect(managerOf("/home/me/.local/bin/arco")).toBeNull()
  expect(kind("C:/Users/me/.local/bin/arco.exe")).toBe("standalone")
  expect(installKind("/x/bun", false)).toBe("source")
})

/** a tar archive of the given files (ustar; a pax header for one name, as some packers write). */
function tar(files: Record<string, string | Buffer>, paxFor?: string): Buffer {
  const blocks: Buffer[] = []
  const header = (name: string, size: number, type: string) => {
    const h = Buffer.alloc(512)
    h.write(name.slice(0, 100), 0)
    h.write("0000644\0", 100)
    h.write("0000000\0", 108)
    h.write("0000000\0", 116)
    h.write(size.toString(8).padStart(11, "0") + "\0", 124)
    h.write("00000000000\0", 136)
    h.write("        ", 148)
    h.write(type, 156)
    h.write("ustar\0", 257)
    h.write("00", 263)
    let sum = 0
    for (const b of h) sum += b
    h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148)
    return h
  }
  const pad = (b: Buffer) => Buffer.concat([b, Buffer.alloc((512 - (b.length % 512)) % 512)])
  for (const [name, content] of Object.entries(files)) {
    const body = Buffer.from(content)
    if (name === paxFor) {
      const record = ` path=${name}\n`
      const rec = Buffer.from(`${record.length + String(record.length).length}${record}`)
      blocks.push(header("PaxHeader", rec.length, "x"), pad(rec))
      blocks.push(header("ignored-short-name", body.length, "0"), pad(body))
    } else blocks.push(header(name, body.length, "0"), pad(body))
  }
  blocks.push(Buffer.alloc(1024))
  return Buffer.concat(blocks)
}

test("one file out of a tar archive, by its name or a pax header's", () => {
  const archive = tar(
    { "package/README.md": "hi", "package/bin/arco": "binary", "package/bin/long-name.txt": "pax" },
    "package/bin/long-name.txt",
  )
  expect(untar(archive, "package/bin/arco")?.toString()).toBe("binary")
  expect(untar(archive, "package/bin/long-name.txt")?.toString()).toBe("pax")
  expect(untar(archive, "package/missing")).toBeNull()
})

// a registry with arcocode 9.9.9 (latest) and its executable for this platform.
const target = currentTarget()!
let server: ReturnType<typeof Bun.serve>
const hookFile = target.startsWith("win32") ? "arco-hook.exe" : "arco-hook"
const tarball = Bun.gzipSync(
  new Uint8Array(tar({ [`package/bin/${exeName(target)}`]: "NEW ARCO", [`package/bin/${hookFile}`]: "NEW HOOK" })),
)
let integrity = "sha512-" + createHash("sha512").update(tarball).digest("base64")
let latest = "9.9.9"
/** where the registry says the package is, when not its own /pkg.tgz. */
let tarballAt: string | null = null
beforeAll(() => {
  server = Bun.serve({
    port: 0,
    fetch(req) {
      const u = new URL(req.url)
      if (u.pathname === "/arcocode")
        return Response.json({
          name: "arcocode",
          "dist-tags": { latest, next: "10.0.0-next.1" },
          versions: { [latest]: {}, "9.9.8": {}, "10.0.0-next.1": {} },
        })
      if (u.pathname === `/${platformPackage(target)}/9.9.9`)
        return Response.json({ version: "9.9.9", dist: { tarball: tarballAt ?? `${u.origin}/pkg.tgz`, integrity } })
      if (u.pathname === "/pkg.tgz") return new Response(tarball)
      return new Response("not found", { status: 404 })
    },
  })
  process.env.NPM_CONFIG_REGISTRY = `http://localhost:${server.port}`
})
afterAll(() => {
  server?.stop(true)
  delete process.env.NPM_CONFIG_REGISTRY
})

test("a standalone executable is replaced from the registry, with arco-hook beside it, only when the download matches its checksum", async () => {
  const dir = path.join(tmp, "standalone")
  mkdirSync(dir, { recursive: true })
  const exe = path.join(dir, exeName(target))
  writeFileSync(exe, "OLD ARCO")
  writeFileSync(path.join(dir, hookFile), "OLD HOOK")

  // a download that doesn't match the registry's checksum changes nothing.
  const good = integrity
  integrity = "sha512-" + createHash("sha512").update("something else").digest("base64")
  await expect(replaceExecutable(exe, target, "9.9.9")).rejects.toMatchObject({ reason: "checksum_mismatch" })
  expect(readFileSync(exe, "utf8")).toBe("OLD ARCO")
  expect(readFileSync(path.join(dir, hookFile), "utf8")).toBe("OLD HOOK")
  expect(downloads()).toEqual([]) // a download that isn't the package isn't kept to carry on from
  integrity = good

  // what's left of another version's download goes.
  mkdirSync(path.join(tmp, "home", "downloads"), { recursive: true })
  writeFileSync(path.join(tmp, "home", "downloads", "arcocode-x-9.9.8.tgz.part"), "old")
  await replaceExecutable(exe, target, "9.9.9")
  expect(readFileSync(exe, "utf8")).toBe("NEW ARCO")
  expect(readFileSync(path.join(dir, hookFile), "utf8")).toBe("NEW HOOK")
  expect(downloads()).toEqual([])
  // on Windows the running files are renamed aside, and removed by the next update.
  const aside = readdirSync(dir).filter((f) => f.includes(".old."))
  expect(aside.length).toBe(process.platform === "win32" ? 2 : 0)
  cleanupMovedAside(exe)
  expect(readdirSync(dir).sort()).toEqual([exeName(target), hookFile].sort())
})

test("an update whose download drops part way asks for the rest, and installs", async () => {
  // the package, from a server that drops the first connection half way through it, as a slow line's did.
  let first = true
  const asked: (string | undefined)[] = []
  const flaky = http.createServer((req, res) => {
    asked.push(req.headers.range)
    const from = Number(/^bytes=(\d+)-$/.exec(String(req.headers.range ?? ""))?.[1] ?? 0)
    const body = tarball.subarray(from)
    res.writeHead(from ? 206 : 200, {
      "content-length": String(body.length),
      ...(from ? { "content-range": `bytes ${from}-${tarball.length - 1}/${tarball.length}` } : {}),
    })
    if (!first) return res.end(body)
    first = false
    res.write(body.subarray(0, Math.floor(body.length / 2)))
    setTimeout(() => res.socket?.destroy(), 50)
  })
  await new Promise<void>((r) => flaky.listen(0, "127.0.0.1", r))
  tarballAt = `http://127.0.0.1:${(flaky.address() as { port: number }).port}/pkg.tgz`
  const dir = path.join(tmp, "flaky")
  mkdirSync(dir, { recursive: true })
  const exe = path.join(dir, exeName(target))
  writeFileSync(exe, "OLD ARCO")
  try {
    const said: string[] = []
    await replaceExecutable(exe, target, "9.9.9", (l) => said.push(l))
    expect(readFileSync(exe, "utf8")).toBe("NEW ARCO")
    expect(asked[0]).toBeUndefined()
    expect(asked[1]).toMatch(/^bytes=[1-9]\d*-$/)
    expect(said.some((l) => l.includes("asking for the rest"))).toBe(true)
    expect(downloads()).toEqual([])
  } finally {
    tarballAt = null
    flaky.closeAllConnections()
    flaky.close()
  }
})

test("update: a source checkout is left to git; a channel behind this arco is up to date, not a downgrade", async () => {
  await expect(updateArco("latest", () => {}, "/checkout/bun")).rejects.toMatchObject({
    reason: "source_checkout",
    next: "git pull",
  })
  await expect(updateArco("1.2.3")).rejects.toMatchObject({ reason: "no_such_version" })
  latest = "0.0.0"
  try {
    expect(await updateArco("latest")).toMatchObject({ updated: false, from: VERSION, to: VERSION })
  } finally {
    latest = "9.9.9"
  }
})

test("arco update --check says what the channel has, without the daemon", async () => {
  const p = Bun.spawn([process.execPath, MAIN, "update", "--check", "--json"], {
    env: {
      ...process.env,
      ARCO_HOME: path.join(tmp, "home"),
      ARCO_SOCKET: process.platform === "win32" ? `\\\\.\\pipe\\arco-release-${process.pid}` : path.join(tmp, "s.sock"),
    },
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  })
  const [out, , code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  expect(code).toBe(0)
  expect(JSON.parse(out)).toEqual({
    current: VERSION,
    channel: "latest",
    latest: "9.9.9",
    newer: true,
    install: "source",
  })
})

test("the npm launcher runs this platform's executable from its package, with its exit code", async () => {
  if (!Bun.which("node")) return
  const nm = path.join(tmp, "npm", "node_modules")
  mkdirSync(path.join(nm, "arcocode", "bin"), { recursive: true })
  copyFileSync(LAUNCHER, path.join(nm, "arcocode", "bin", "arco.js"))
  const run = async (...args: string[]) => {
    const p = Bun.spawn(["node", path.join(nm, "arcocode", "bin", "arco.js"), ...args], {
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
    })
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
    return { out: out.trim(), err, code }
  }
  // without its platform package (installed with --omit=optional), it says so.
  const missing = await run("--version")
  expect(missing.code).toBe(1)
  expect(missing.err).toContain("--omit=optional")

  // this platform's package holds an executable: bun stands in for arco.
  const bin = path.join(nm, platformPackage(target), "bin")
  mkdirSync(bin, { recursive: true })
  const exe = path.join(bin, exeName(target))
  try {
    linkSync(process.execPath, exe)
  } catch {
    copyFileSync(process.execPath, exe)
  }
  const r = await run("-e", "console.log(JSON.stringify(process.argv.slice(-2))); process.exit(3)", "a b", "c")
  expect([r.out, r.code]).toEqual(['["a b","c"]', 3])
})

test("the database is copied before a newer arco migrates it; an older arco refuses a newer one", () => {
  const dir = path.join(tmp, "db")
  mkdirSync(dir, { recursive: true })
  const file = path.join(dir, "arco.db")
  const olderDatabase = () => {
    const db = new Database(file, { create: true })
    db.exec(MIGRATIONS[0]!)
    db.exec("PRAGMA user_version = 1")
    db.close()
  }
  olderDatabase()
  new Store(file).db.close()
  const backups = path.join(dir, "backups")
  const first = readdirSync(backups)
  expect(first).toHaveLength(1)
  expect(first[0]).toMatch(/^arco-v1-.*\.db$/)
  const copy = new Database(path.join(backups, first[0]!))
  expect((copy.query("PRAGMA user_version").get() as any).user_version).toBe(1)
  copy.close()

  // a database already at this version isn't copied again; the newest three copies are kept.
  new Store(file).db.close()
  expect(readdirSync(backups)).toHaveLength(1)
  for (let i = 0; i < 4; i++) {
    for (const f of readdirSync(dir)) if (f.startsWith("arco.db")) rmSync(path.join(dir, f))
    olderDatabase()
    new Store(file).db.close()
  }
  expect(readdirSync(backups)).toHaveLength(3)

  const db = new Database(file)
  db.exec(`PRAGMA user_version = ${MIGRATIONS.length + 1}`)
  db.close()
  expect(() => new Store(file)).toThrow(expect.objectContaining({ reason: "database_newer", next: "arco update" }))
  expect(existsSync(file)).toBe(true)
})

test("the install scripts put arco and arco-hook in place from the registry, after checking the download", async () => {
  const win = process.platform === "win32"
  const names = win ? ["arco.exe", "arco-hook.exe"] : ["arco", "arco-hook"]
  const pkg = Bun.gzipSync(
    new Uint8Array(tar({ [`package/bin/${names[0]}`]: "ARCO", [`package/bin/${names[1]}`]: "HOOK" })),
  )
  const sri = "sha512-" + createHash("sha512").update(pkg).digest("base64")
  const registry = Bun.serve({
    port: 0,
    fetch(req) {
      const u = new URL(req.url)
      if (u.pathname === "/pkg.tgz") return new Response(pkg)
      if (u.pathname.startsWith("/@arcocode/"))
        return Response.json({ version: "9.9.9", dist: { tarball: `${u.origin}/pkg.tgz`, integrity: sri } })
      return new Response("not found", { status: 404 })
    },
  })
  try {
    const dir = path.join(tmp, "installed")
    const script = path.join(import.meta.dir, "../../../scripts/npm", win ? "install.ps1" : "install.sh")
    const argv = win ? ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script] : ["sh", script]
    const p = Bun.spawn(argv, {
      env: { ...process.env, NPM_CONFIG_REGISTRY: `http://localhost:${registry.port}`, ARCO_INSTALL_DIR: dir },
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
    })
    const [, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
    expect({ code, err }).toEqual({ code: 0, err: "" })
    expect(names.map((n) => readFileSync(path.join(dir, n), "utf8"))).toEqual(["ARCO", "HOOK"])
  } finally {
    registry.stop(true)
  }
}, 60_000)
