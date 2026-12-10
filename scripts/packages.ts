/**
 * arco for other package managers, from a GitHub release's archives and their SHA256SUMS: a Homebrew formula
 * (macOS, Linux), a Scoop manifest and WinGet manifests (Windows), and the AUR's arcocode-bin (Arch Linux). each
 * names the release's archive for its platform and the archive's checksum; installed, it's the same arco and
 * arco-hook as everywhere else, and `arco update` leaves it to its package manager.
 *
 *   bun scripts/packages.ts <version> --sums <SHA256SUMS> [--out dist/packages]
 *
 * the release workflow writes them for each tag and attaches them to its release, and pushes the formula and the
 * Scoop manifest to their repositories when it's given a token for them. a pull request to winget-pkgs and a push
 * to the AUR are the maintainer's (CONTRIBUTING.md, "Releases and the changelog").
 */
import path from "node:path"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { NPM_PACKAGE, WINGET_ID } from "../packages/core/src/platform/release.ts"

export const REPO = "rishhabhx/arco-code"
export const HOMEPAGE = `https://github.com/${REPO}`
const SUMMARY = "Parallel coding agents, orchestrated: Claude Code, Codex, OpenCode and others, one git worktree each"
const DESCRIPTION =
  "arco runs coding agents (Claude Code, Codex, OpenCode, Antigravity, Grok Build and others) side by side, each in its own git worktree, from one terminal dashboard: live terminals, diffs, reviews across agents, conflicts predicted before you merge, and several accounts per provider."

/** a release archive's file name for a target. */
export const archive = (target: string) => `arco-${target}.${target.startsWith("win32") ? "zip" : "tar.gz"}`
export const releaseUrl = (version: string, file: string) => `${HOMEPAGE}/releases/download/v${version}/${file}`

/** SHA256SUMS as sha256sum writes it: "<hex>  <file>" a line. */
export function readSums(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of text.split(/\r?\n/)) {
    const m = /^([0-9a-f]{64})\s+\*?(\S+)$/i.exec(line.trim())
    if (m) out[m[2]!] = m[1]!.toLowerCase()
  }
  return out
}

function sumOf(sums: Record<string, string>, target: string): string {
  const s = sums[archive(target)]
  if (!s) throw new Error(`SHA256SUMS has no ${archive(target)}`)
  return s
}

/** the Homebrew formula: macOS on Apple silicon and Intel, Linux on x64 and arm64. */
export function homebrewFormula(version: string, sums: Record<string, string>): string {
  const pick = (t: string) => `      url "${releaseUrl(version, archive(t))}"\n      sha256 "${sumOf(sums, t)}"`
  return `# arco's Homebrew formula, written by scripts/packages.ts for each release.
class Arcocode < Formula
  desc "${SUMMARY}"
  homepage "${HOMEPAGE}"
  version "${version}"
  license "MIT"

  on_macos do
    on_arm do
${pick("darwin-arm64")}
    end
    on_intel do
${pick("darwin-x64")}
    end
  end

  on_linux do
    on_arm do
${pick("linux-arm64")}
    end
    on_intel do
${pick("linux-x64")}
    end
  end

  def install
    bin.install "arco", "arco-hook"
  end

  test do
    assert_match version.to_s, shell_output("#{bin}/arco --version")
  end
end
`
}

/** the Scoop manifest: 64-bit and arm64 Windows, with what Scoop needs to update itself from the next release. */
export function scoopManifest(version: string, sums: Record<string, string>): string {
  const arch = (t: string) => ({ url: releaseUrl(version, archive(t)), hash: sumOf(sums, t) })
  const auto = (t: string) => ({
    url: `${HOMEPAGE}/releases/download/v$version/${archive(t)}`,
    hash: { url: `${HOMEPAGE}/releases/download/v$version/SHA256SUMS`, regex: `$sha256\\s+${archive(t)}` },
  })
  return `${JSON.stringify(
    {
      version,
      description: SUMMARY,
      homepage: HOMEPAGE,
      license: "MIT",
      architecture: { "64bit": arch("win32-x64"), arm64: arch("win32-arm64") },
      bin: "arco.exe",
      checkver: { github: HOMEPAGE },
      autoupdate: { architecture: { "64bit": auto("win32-x64"), arm64: auto("win32-arm64") } },
    },
    null,
    4,
  )}\n`
}

/** the WinGet manifests (version, installer, locale), as a pull request to microsoft/winget-pkgs adds them. */
export function wingetManifests(version: string, sums: Record<string, string>): Record<string, string> {
  const head = (type: string) =>
    `# written by scripts/packages.ts\n# yaml-language-server: $schema=https://aka.ms/winget-manifest.${type}.1.10.0.schema.json\n`
  const id = WINGET_ID
  const installer = (t: string, arch: string) =>
    `  - Architecture: ${arch}\n    InstallerUrl: ${releaseUrl(version, archive(t))}\n    InstallerSha256: ${sumOf(sums, t).toUpperCase()}`
  return {
    [`${id}.yaml`]: `${head("version")}PackageIdentifier: ${id}\nPackageVersion: ${version}\nDefaultLocale: en-US\nManifestType: version\nManifestVersion: 1.10.0\n`,
    [`${id}.installer.yaml`]: `${head("installer")}PackageIdentifier: ${id}
PackageVersion: ${version}
InstallerType: zip
NestedInstallerType: portable
NestedInstallerFiles:
  - RelativeFilePath: arco.exe
    PortableCommandAlias: arco
Commands:
  - arco
Installers:
${installer("win32-x64", "x64")}
${installer("win32-arm64", "arm64")}
ManifestType: installer
ManifestVersion: 1.10.0
`,
    [`${id}.locale.en-US.yaml`]: `${head("defaultLocale")}PackageIdentifier: ${id}
PackageVersion: ${version}
PackageLocale: en-US
Publisher: rishhabhx
PackageName: arco
PackageUrl: ${HOMEPAGE}
License: MIT
LicenseUrl: ${HOMEPAGE}/blob/main/LICENSE
ShortDescription: ${JSON.stringify(SUMMARY)}
Description: ${JSON.stringify(DESCRIPTION)}
Moniker: ${NPM_PACKAGE}
Tags:
  - coding-agents
  - claude-code
  - codex
  - cli
  - git-worktree
ReleaseNotesUrl: ${HOMEPAGE}/releases/tag/v${version}
ManifestType: defaultLocale
ManifestVersion: 1.10.0
`,
  }
}

/** the AUR's arcocode-bin: its PKGBUILD and the .SRCINFO the AUR reads (glibc builds; musl is for Alpine). */
export function aurPackage(version: string, sums: Record<string, string>): { PKGBUILD: string; ".SRCINFO": string } {
  const pkgver = version.replace(/-/g, "_")
  const x64 = releaseUrl(version, archive("linux-x64"))
  const arm = releaseUrl(version, archive("linux-arm64"))
  const PKGBUILD = `# Maintainer: rishhabhx
# written by scripts/packages.ts for each release
pkgname=${NPM_PACKAGE}-bin
pkgver=${pkgver}
pkgrel=1
pkgdesc="${SUMMARY}"
arch=('x86_64' 'aarch64')
url="${HOMEPAGE}"
license=('MIT')
depends=('git')
provides=('arco')
conflicts=('arco')
options=('!strip')
source_x86_64=("arco-${version}-x86_64.tar.gz::${x64}")
source_aarch64=("arco-${version}-aarch64.tar.gz::${arm}")
sha256sums_x86_64=('${sumOf(sums, "linux-x64")}')
sha256sums_aarch64=('${sumOf(sums, "linux-arm64")}')

package() {
  install -Dm755 arco "$pkgdir/usr/bin/arco"
  install -Dm755 arco-hook "$pkgdir/usr/bin/arco-hook"
}
`
  const SRCINFO = `pkgbase = ${NPM_PACKAGE}-bin
\tpkgdesc = ${SUMMARY}
\tpkgver = ${pkgver}
\tpkgrel = 1
\turl = ${HOMEPAGE}
\tarch = x86_64
\tarch = aarch64
\tlicense = MIT
\tdepends = git
\tprovides = arco
\tconflicts = arco
\toptions = !strip
\tsource_x86_64 = arco-${version}-x86_64.tar.gz::${x64}
\tsha256sums_x86_64 = ${sumOf(sums, "linux-x64")}
\tsource_aarch64 = arco-${version}-aarch64.tar.gz::${arm}
\tsha256sums_aarch64 = ${sumOf(sums, "linux-arm64")}

pkgname = ${NPM_PACKAGE}-bin
`
  return { PKGBUILD, ".SRCINFO": SRCINFO }
}

/** every package manager's files, by path under the output folder. */
export function allPackages(version: string, sums: Record<string, string>): Record<string, string> {
  const files: Record<string, string> = {
    "homebrew/arcocode.rb": homebrewFormula(version, sums),
    "scoop/arcocode.json": scoopManifest(version, sums),
  }
  const w = `winget/manifests/${WINGET_ID[0]!.toLowerCase()}/${WINGET_ID.split(".").join("/")}/${version}`
  for (const [name, text] of Object.entries(wingetManifests(version, sums))) files[`${w}/${name}`] = text
  for (const [name, text] of Object.entries(aurPackage(version, sums))) files[`aur/${NPM_PACKAGE}-bin/${name}`] = text
  return files
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  const flag = (name: string) => {
    const i = args.indexOf(name)
    return i >= 0 ? args[i + 1] : undefined
  }
  const version = args.find((a, i) => !a.startsWith("--") && !args[i - 1]?.startsWith("--"))
  const sumsFile = flag("--sums")
  if (!version || !sumsFile) {
    console.error("usage: bun scripts/packages.ts <version> --sums <SHA256SUMS> [--out dist/packages]")
    process.exit(2)
  }
  const out = path.resolve(flag("--out") ?? "dist/packages")
  const files = allPackages(version, readSums(readFileSync(sumsFile, "utf8")))
  for (const [rel, text] of Object.entries(files)) {
    const file = path.join(out, rel)
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, text)
    console.log(`wrote ${path.relative(process.cwd(), file)}`)
  }
}
