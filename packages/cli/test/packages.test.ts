/**
 * arco for other package managers (scripts/packages.ts): each manifest names the release's archive for its platform
 * with that archive's checksum from SHA256SUMS, installs both executables, and is what its package manager reads.
 */
import { afterAll, expect, test } from "bun:test"
import path from "node:path"
import os from "node:os"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import {
  allPackages,
  archive,
  aurPackage,
  homebrewFormula,
  readSums,
  releaseUrl,
  scoopManifest,
  wingetManifests,
} from "../../../scripts/packages.ts"
import { TARGETS } from "../../core/src/platform/release.ts"

const V = "1.2.3"
/** a SHA256SUMS for every target's archive, each checksum different. */
const SUMS_TEXT =
  TARGETS.map(
    (t, i) =>
      `${String(i + 1)
        .repeat(64)
        .slice(0, 64)}  ${archive(t)}`,
  ).join("\n") + "\n"
const sums = readSums(SUMS_TEXT)
const sum = (t: string) => sums[archive(t)]!
const dir = mkdtempSync(path.join(os.tmpdir(), "arco-packages-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

test("SHA256SUMS is read as sha256sum writes it", () => {
  expect(Object.keys(sums).sort()).toEqual(TARGETS.map(archive).sort())
  expect(readSums("ABCDEF".repeat(11).slice(0, 64) + " *arco-x.zip\nnot a line\n")).toEqual({
    "arco-x.zip": "abcdef".repeat(11).slice(0, 64),
  })
  expect(archive("win32-x64")).toBe("arco-win32-x64.zip")
  expect(archive("linux-arm64-musl")).toBe("arco-linux-arm64-musl.tar.gz")
})

test("the Homebrew formula has each macOS and Linux archive with its checksum, and installs both executables", () => {
  const rb = homebrewFormula(V, sums)
  expect(rb).toContain("class Arcocode < Formula")
  expect(rb).toContain(`version "${V}"`)
  for (const t of ["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64"]) {
    expect(rb).toContain(`url "${releaseUrl(V, archive(t))}"`)
    expect(rb).toContain(`sha256 "${sum(t)}"`)
  }
  expect(rb).not.toContain("musl")
  expect(rb).toContain('bin.install "arco", "arco-hook"')
  expect(releaseUrl(V, "x.zip")).toBe("https://github.com/rishhabhx/arco-code/releases/download/v1.2.3/x.zip")
})

test("the Scoop manifest has 64-bit and arm64 Windows, and updates itself from the next release's SHA256SUMS", () => {
  const m = JSON.parse(scoopManifest(V, sums))
  expect(m).toMatchObject({ version: V, license: "MIT", bin: "arco.exe" })
  expect(m.architecture["64bit"]).toEqual({ url: releaseUrl(V, "arco-win32-x64.zip"), hash: sum("win32-x64") })
  expect(m.architecture.arm64).toEqual({ url: releaseUrl(V, "arco-win32-arm64.zip"), hash: sum("win32-arm64") })
  expect(m.autoupdate.architecture["64bit"].url).toContain("/v$version/arco-win32-x64.zip")
  expect(m.autoupdate.architecture["64bit"].hash.url).toContain("/v$version/SHA256SUMS")
})

test("the WinGet manifests install the zip's arco.exe as the arco command, for x64 and arm64", () => {
  const w = wingetManifests(V, sums)
  expect(Object.keys(w).sort()).toEqual([
    "rishhabhx.arcocode.installer.yaml",
    "rishhabhx.arcocode.locale.en-US.yaml",
    "rishhabhx.arcocode.yaml",
  ])
  const inst = w["rishhabhx.arcocode.installer.yaml"]!
  expect(inst).toContain("InstallerType: zip")
  expect(inst).toContain("NestedInstallerType: portable")
  expect(inst).toContain("PortableCommandAlias: arco")
  expect(inst).toContain(`InstallerSha256: ${sum("win32-x64").toUpperCase()}`)
  expect(inst).toContain(`InstallerSha256: ${sum("win32-arm64").toUpperCase()}`)
  // text with a colon in it is quoted, or YAML reads it as a key.
  expect(w["rishhabhx.arcocode.locale.en-US.yaml"]).toMatch(
    /^ShortDescription: "Parallel coding agents, orchestrated: /m,
  )
  for (const f of Object.values(w)) {
    expect(f).toContain(`PackageVersion: ${V}`)
    expect(f).toContain("ManifestVersion: 1.10.0")
  }
})

test("the AUR's arcocode-bin installs both executables unstripped, and its .SRCINFO says what its PKGBUILD does", () => {
  const a = aurPackage("1.2.3-next.4", sums)
  expect(a.PKGBUILD).toContain("pkgname=arcocode-bin")
  expect(a.PKGBUILD).toContain("pkgver=1.2.3_next.4")
  expect(a.PKGBUILD).toContain("options=('!strip')")
  expect(a.PKGBUILD).toContain(`sha256sums_x86_64=('${sum("linux-x64")}')`)
  expect(a.PKGBUILD).toContain(`sha256sums_aarch64=('${sum("linux-arm64")}')`)
  expect(a.PKGBUILD).toContain('install -Dm755 arco-hook "$pkgdir/usr/bin/arco-hook"')
  for (const line of [
    "pkgver = 1.2.3_next.4",
    `sha256sums_x86_64 = ${sum("linux-x64")}`,
    `sha256sums_aarch64 = ${sum("linux-arm64")}`,
    "pkgname = arcocode-bin",
  ])
    expect(a[".SRCINFO"]).toContain(line)
})

test("a release missing an archive writes nothing; the script writes every manager's files", async () => {
  expect(() => homebrewFormula(V, readSums(SUMS_TEXT.replace(/^.*darwin-x64.*$/m, "")))).toThrow("darwin-x64")
  expect(Object.keys(allPackages(V, sums))).toEqual(
    expect.arrayContaining([
      "homebrew/arcocode.rb",
      "scoop/arcocode.json",
      `winget/manifests/r/rishhabhx/arcocode/${V}/rishhabhx.arcocode.installer.yaml`,
      "aur/arcocode-bin/PKGBUILD",
      "aur/arcocode-bin/.SRCINFO",
    ]),
  )
  const sumsFile = path.join(dir, "SHA256SUMS")
  writeFileSync(sumsFile, SUMS_TEXT)
  const script = path.resolve(import.meta.dir, "../../../scripts/packages.ts")
  const p = Bun.spawn([process.execPath, script, V, "--sums", sumsFile, "--out", path.join(dir, "out")], {
    stdout: "pipe",
    stderr: "pipe",
  })
  expect(await p.exited).toBe(0)
  expect(readFileSync(path.join(dir, "out", "homebrew", "arcocode.rb"), "utf8")).toBe(homebrewFormula(V, sums))
  expect(existsSync(path.join(dir, "out", "aur", "arcocode-bin", ".SRCINFO"))).toBe(true)
  const bad = Bun.spawn([process.execPath, script, V], { stdout: "pipe", stderr: "pipe" })
  expect(await bad.exited).toBe(2)
})
