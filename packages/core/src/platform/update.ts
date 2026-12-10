/**
 * `arco update`: install another arco release with whatever installed this one.
 *
 * a global npm, bun, pnpm or yarn install is updated by that package manager; a single executable
 * (the install scripts, `bun run install:local`) replaces itself with the platform package's
 * executable from the npm registry, checked against the registry's sha512. anything else (npx,
 * a project's node_modules, Homebrew and the like, a source checkout) is left to its owner, with
 * the command that updates it.
 *
 * Windows can't replace a running executable, and the daemon runs from the same file as the CLI.
 * it can rename one, though, so the running file is moved aside first: the daemon and its agents
 * keep running from the moved file until it restarts, and the new file takes the old path, which
 * agents' hook settings name.
 */
import path from "node:path"
import { createHash } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { ArcoError } from "../protocol.ts"
import { paths } from "./paths.ts"
import { download, netReason, progressText, type DownloadProgress } from "./download.ts"
import { resolveArgv } from "../agents/adapters.ts"
import { VERSION } from "../version.ts"
import {
  NPM_PACKAGE,
  compareVersions,
  currentTarget,
  exeName,
  installKind,
  managerOf,
  isVersion,
  packageManagerCommand,
  platformPackage,
  type InstallKind,
  type Target,
} from "./release.ts"

export const CHANNELS = ["latest", "next"] as const

export function registryUrl(): string {
  const r = process.env.NPM_CONFIG_REGISTRY || process.env.npm_config_registry || "https://registry.npmjs.org"
  return r.replace(/\/+$/, "")
}

async function getJson(url: string, abbreviated = false): Promise<any> {
  let res: Response
  try {
    res = await fetch(url, {
      headers: abbreviated ? { accept: "application/vnd.npm.install-v1+json" } : {},
      signal: AbortSignal.timeout(20_000),
    })
  } catch (e: any) {
    throw new ArcoError("registry_unreachable", `Couldn't reach the npm registry (${registryUrl()}): ${netReason(e)}.`)
  }
  if (res.status === 404) return null
  if (!res.ok) throw new ArcoError("registry_error", `The npm registry answered ${res.status} for ${url}`)
  return res.json()
}

/** the version a channel (latest, next) or an exact version names, from the registry. */
export async function resolveRelease(spec: string): Promise<string> {
  const doc = await getJson(`${registryUrl()}/${NPM_PACKAGE}`, true)
  if (!doc) throw new ArcoError("not_published", `${NPM_PACKAGE} isn't on ${registryUrl()} yet.`)
  if (isVersion(spec)) {
    if (!doc.versions?.[spec.replace(/^v/, "")])
      throw new ArcoError("no_such_version", `There is no arco ${spec} on the registry.`, "arco update --check")
    return spec.replace(/^v/, "")
  }
  const v = doc["dist-tags"]?.[spec]
  if (typeof v !== "string")
    throw new ArcoError(
      "no_such_channel",
      `The registry has no "${spec}" release of arco (channels: ${CHANNELS.join(", ")}).`,
    )
  return v
}

export interface UpdateCheck {
  current: string
  channel: string
  latest: string
  newer: boolean
  install: InstallKind
}

export async function checkUpdate(channel = "latest"): Promise<UpdateCheck> {
  const latest = await resolveRelease(channel)
  return {
    current: VERSION,
    channel,
    latest,
    newer: compareVersions(latest, VERSION) > 0,
    install: await detectInstall(),
  }
}

/** how this arco was installed; asks npm where its global folder is when that decides it. */
export async function detectInstall(exe = process.execPath): Promise<InstallKind> {
  const kind = installKind(exe)
  if (kind !== "npm" && kind !== "project") return kind
  return installKind(exe, true, await npmGlobalRoot())
}

/**
 * a package manager's argv. its shims are run as they are when arco can't read them (the Node
 * installer's npm.cmd picks between two npm copies itself): these arguments are fixed words, never
 * a prompt, so the batch file's command line can't change them.
 */
function packageManagerArgv(argv: string[]): string[] {
  try {
    return resolveArgv(argv)
  } catch {
    const found = Bun.which(argv[0]!)
    if (!found) throw new ArcoError("not_found", `${argv[0]} isn't on PATH, and it's what installed arco.`)
    return [found, ...argv.slice(1)]
  }
}

async function npmGlobalRoot(): Promise<string | null> {
  try {
    const p = Bun.spawn(packageManagerArgv(["npm", "root", "--global"]), {
      stdout: "pipe",
      stderr: "ignore",
      windowsHide: true,
    })
    const out = (await new Response(p.stdout).text()).trim()
    return (await p.exited) === 0 && out ? out : null
  } catch {
    return null
  }
}

export interface UpdateResult {
  from: string
  to: string
  updated: boolean
  install: InstallKind
  /** where the new executable is. */
  executable: string
}

/**
 * updates to `spec` (a channel or a version). a channel older than this arco is not a downgrade
 * anyone asked for, so it is reported as up to date; an exact version is installed as asked.
 */
export async function updateArco(
  spec = "latest",
  log: (line: string) => void = () => {},
  exe = process.execPath,
  opts: { quiet?: boolean; progress?: (p: DownloadProgress) => void } = {},
): Promise<UpdateResult> {
  const install = await detectInstall(exe)
  const to = await resolveRelease(spec)
  const order = compareVersions(to, VERSION)
  if (order === 0 || (order < 0 && !isVersion(spec)))
    return { from: VERSION, to: VERSION, updated: false, install, executable: exe }

  if (install === "source")
    throw new ArcoError("source_checkout", "This arco runs from a source checkout; update it with git.", "git pull")
  if (install === "npx")
    throw new ArcoError(
      "npx_run",
      "npx runs whatever version it is asked for; there is nothing installed to update.",
      `npx ${NPM_PACKAGE}@${to}`,
    )
  if (install === "project")
    throw new ArcoError(
      "project_install",
      "This arco is a dependency of a project, which pins its version; update it there.",
      `npm install ${NPM_PACKAGE}@${to}`,
    )
  if (install === "managed") {
    const m = managerOf(exe)
    throw new ArcoError(
      "managed_install",
      `This arco (${exe}) was installed by ${m?.name ?? "another package manager"}; update it with that one${m?.name === "your system's package manager" ? ` (the AUR's ${NPM_PACKAGE}-bin: your AUR helper, e.g. yay -Syu)` : ""}.`,
      m?.command ?? undefined,
    )
  }

  cleanupMovedAside(exe)
  const command = packageManagerCommand(install, to)
  if (command) {
    log(`$ ${command.join(" ")}`)
    const moved = process.platform === "win32" ? moveAside(exe) : null
    // its output is progress, not arco's result: all of it goes to stderr, or line by line to `log` when quiet (the
    // dashboard, whose screen it would scribble over).
    const p = Bun.spawn(packageManagerArgv(command), {
      stdin: opts.quiet ? "ignore" : "inherit",
      stdout: opts.quiet ? "pipe" : 2,
      stderr: opts.quiet ? "pipe" : "inherit",
      windowsHide: true,
    })
    const said: string[] = []
    if (opts.quiet) {
      const lines = async (s: ReadableStream<Uint8Array>) => {
        const reader = s.getReader()
        const decoder = new TextDecoder()
        let rest = ""
        const say = (line: string) => {
          if (!line.trim()) return
          said.push(line.trim())
          log(line.trim())
        }
        for (;;) {
          const r = await reader.read()
          if (r.done) break
          const parts = (rest + decoder.decode(r.value, { stream: true })).split(/\r?\n|\r/)
          rest = parts.pop() ?? ""
          parts.forEach(say)
        }
        say(rest)
      }
      await Promise.all([lines(p.stdout as ReadableStream<Uint8Array>), lines(p.stderr as ReadableStream<Uint8Array>)])
    }
    const code = await p.exited
    if (code !== 0) {
      if (moved && !existsSync(exe)) {
        try {
          mkdirSync(path.dirname(exe), { recursive: true })
          renameSync(moved, exe)
        } catch {}
      }
      throw new ArcoError(
        "update_failed",
        `${command[0]} couldn't install ${NPM_PACKAGE}@${to} (exit ${code}).${process.platform === "win32" ? " If a file was busy, close arco's dashboards and stop the daemon first." : ""}${said.length ? ` It said: ${said.slice(-3).join(" ")}` : ""}`,
        process.platform === "win32" ? "arco daemon stop" : undefined,
      )
    }
    return { from: VERSION, to, updated: true, install, executable: exe }
  }

  const target = currentTarget()
  if (!target) throw new ArcoError("unsupported_platform", `arco isn't built for ${process.platform}-${process.arch}.`)
  await replaceExecutable(exe, target, to, log, { progress: opts.progress })
  return { from: VERSION, to, updated: true, install, executable: exe }
}

/**
 * downloads the platform package's executable, checks it, and puts it in place of `exe`. the download is kept in
 * arco's home while it comes (download.ts): one cut short carries on the next time, and goes once it's in place.
 * `progress` hears how it goes; without it, `log` gets a line at every tenth.
 */
export async function replaceExecutable(
  exe: string,
  target: Target,
  version: string,
  log: (line: string) => void = () => {},
  opts: { progress?: (p: DownloadProgress) => void } = {},
) {
  const pkg = platformPackage(target)
  const meta = await getJson(`${registryUrl()}/${pkg}/${version}`)
  const tarball: string | undefined = meta?.dist?.tarball
  const integrity: string | undefined = meta?.dist?.integrity
  if (!tarball || !integrity?.startsWith("sha512-"))
    throw new ArcoError("not_published", `${pkg} ${version} isn't on ${registryUrl()}.`)
  const downloads = path.join(paths.home, "downloads")
  const name = `${pkg.replace(/^@/, "").replace("/", "-")}-${version}.tgz`
  const file = path.join(downloads, name)
  // what's left of another version's download won't be needed.
  try {
    for (const f of readdirSync(downloads))
      if (f.endsWith(".tgz") || f.endsWith(".tgz.part"))
        if (f !== name && f !== `${name}.part`) rmSync(path.join(downloads, f), { force: true })
  } catch {}
  log(`downloading ${pkg} ${version}`)
  let tenth = 0
  await download(tarball, file, {
    what: `arco ${version}`,
    progress:
      opts.progress ??
      ((p) => {
        const t = p.total ? Math.floor((p.done / p.total) * 10) : 0
        if (t > tenth && t < 10) log(`${t * 10}%  ${progressText(p)}`)
        tenth = Math.max(tenth, t)
      }),
    retrying: (why, p, wait) =>
      log(`${why} at ${progressText({ ...p, rate: null })}; asking for the rest in ${Math.round(wait / 1000)} s`),
  })
  const tgz = readFileSync(file)
  if ("sha512-" + createHash("sha512").update(tgz).digest("base64") !== integrity) {
    rmSync(file, { force: true })
    throw new ArcoError(
      "checksum_mismatch",
      `${pkg} ${version} doesn't match the registry's checksum; nothing was changed, and the download was removed.`,
    )
  }
  const tar = Bun.gunzipSync(tgz)
  const binary = untar(tar, `package/bin/${exeName(target)}`)
  if (!binary) throw new ArcoError("bad_package", `${pkg} ${version} has no bin/${exeName(target)}.`)
  // arco-hook, which agents' hooks run beside arco; older packages have none.
  const hookFile = hookName(target)
  const hook = untar(tar, `package/bin/${hookFile}`)
  putFile(exe, binary)
  if (hook) putFile(path.join(path.dirname(exe), hookFile), hook)
  rmSync(file, { force: true })
}

/** arco-hook's file name on a target. */
const hookName = (target: Target) => (target.startsWith("win32") ? "arco-hook.exe" : "arco-hook")

/** writes `file` from `bytes`; on Windows a running file is renamed aside (the next update removes it). */
function putFile(file: string, bytes: Uint8Array) {
  const fresh = `${file}.new`
  try {
    writeFileSync(fresh, bytes)
  } catch (e: any) {
    if (e?.code !== "EACCES" && e?.code !== "EPERM") throw e
    throw new ArcoError(
      "not_writable",
      `arco can't write to ${path.dirname(file)}, where it is installed.`,
      process.platform === "win32" ? undefined : "sudo arco update",
    )
  }
  if (process.platform !== "win32") chmodSync(fresh, 0o755)
  if (process.platform === "win32" && existsSync(file)) {
    // the running file can be renamed but not replaced; the next update removes it.
    const old = `${file}.old.${Date.now()}`
    renameSync(file, old)
    try {
      renameSync(fresh, file)
    } catch (e) {
      renameSync(old, file)
      throw e
    }
  } else renameSync(fresh, file)
}

/** moves the running executable out of the package manager's folder, which it can then replace. */
function moveAside(exe: string): string | null {
  const dir = path.join(paths.home, "trash")
  try {
    mkdirSync(dir, { recursive: true })
    const dest = path.join(dir, `${path.basename(exe, path.extname(exe))}-${VERSION}-${Date.now()}${path.extname(exe)}`)
    renameSync(exe, dest)
    return dest
  } catch {
    return null // another drive: the package manager may still manage, or say the file is busy
  }
}

/** removes executables earlier updates moved aside, once nothing runs them any more. */
export function cleanupMovedAside(exe = process.execPath) {
  const remove = (file: string) => {
    try {
      rmSync(file, { force: true })
    } catch {} // still running
  }
  const trash = path.join(paths.home, "trash")
  if (existsSync(trash)) for (const f of readdirSync(trash)) remove(path.join(trash, f))
  const dir = path.dirname(exe)
  const base = path.basename(exe)
  const hook = process.platform === "win32" ? "arco-hook.exe" : "arco-hook"
  try {
    for (const f of readdirSync(dir))
      if (f.startsWith(`${base}.old.`) || f.startsWith(`${hook}.old.`)) remove(path.join(dir, f))
  } catch {}
}

/** one file from a tar archive (ustar, as npm packs), or null. */
export function untar(tar: Uint8Array, name: string): Buffer | null {
  return untarEntries(tar, (entry) => entry === name).get(name) ?? null
}

/** the files of a tar archive whose names `want` accepts, by name. */
export function untarEntries(tar: Uint8Array, want: (name: string) => boolean): Map<string, Buffer> {
  const found = new Map<string, Buffer>()
  const buf = Buffer.from(tar.buffer, tar.byteOffset, tar.byteLength)
  let at = 0
  let longName: string | null = null
  while (at + 512 <= buf.length) {
    const header = buf.subarray(at, at + 512)
    if (header.every((b) => b === 0)) break
    const field = (from: number, len: number) => header.toString("utf8", from, from + len).replace(/\0.*$/s, "")
    const size = parseInt(field(124, 12).trim() || "0", 8)
    const type = String.fromCharCode(header[156]!)
    const prefix = field(345, 155)
    const entry = longName ?? (prefix ? `${prefix}/${field(0, 100)}` : field(0, 100))
    longName = null
    const body = buf.subarray(at + 512, at + 512 + size)
    if (type === "x") {
      // a pax header: its path record, if any, names the next entry.
      const m = /\d+ path=([^\n]*)\n/.exec(body.toString("utf8"))
      if (m) longName = m[1]!
    } else if (type === "L") longName = body.toString("utf8").replace(/\0.*$/s, "")
    else if ((type === "0" || type === "\0") && want(entry)) found.set(entry, Buffer.from(body))
    at += 512 + Math.ceil(size / 512) * 512
  }
  return found
}
