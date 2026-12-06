/**
 * fetch Microsoft's ConPTY (conpty.dll + OpenConsole.exe) for Windows builds and for running from
 * source:  bun run fetch-conpty
 *
 * the package is pinned and its SHA-256 checked. the files for x64 and arm64 land in
 * vendor/conpty/<version>/<arch>/ (not committed); the build embeds the ones for its machine.
 * with --optional (as `bun install` runs it), a failure is a warning: arco then runs Windows
 * sessions on Bun's built-in console. off Windows, there is nothing to do.
 */
import path from "node:path"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { inflateRawSync } from "node:zlib"
import { CONPTY_ARCHES, CONPTY_SHA256, CONPTY_VERSION } from "../packages/core/src/terminal/conpty.ts"

const optional = process.argv.includes("--optional")
const root = path.resolve(import.meta.dir, "..")
const vendor = path.join(root, "vendor", "conpty", CONPTY_VERSION)
const URL = `https://api.nuget.org/v3-flatcontainer/microsoft.windows.console.conpty/${CONPTY_VERSION}/microsoft.windows.console.conpty.${CONPTY_VERSION}.nupkg`

/** where each file sits in the package, by arch. */
const ENTRIES = (arch: string) => ({
  "conpty.dll": `runtimes/win-${arch}/native/conpty.dll`,
  "OpenConsole.exe": `build/native/runtimes/${arch}/OpenConsole.exe`,
})

/** the named entries of a zip archive (a .nupkg is one). only stored and deflated entries occur. */
function unzip(zip: Buffer, wanted: Set<string>): Map<string, Buffer> {
  const out = new Map<string, Buffer>()
  let eocd = zip.length - 22
  while (eocd >= 0 && zip.readUInt32LE(eocd) !== 0x06054b50) eocd--
  if (eocd < 0) throw new Error("not a zip archive")
  let at = zip.readUInt32LE(eocd + 16)
  for (let i = zip.readUInt16LE(eocd + 10); i > 0; i--) {
    if (zip.readUInt32LE(at) !== 0x02014b50) throw new Error("bad zip directory")
    const method = zip.readUInt16LE(at + 10)
    const size = zip.readUInt32LE(at + 20)
    const nameLen = zip.readUInt16LE(at + 28)
    const name = zip.toString("utf8", at + 46, at + 46 + nameLen)
    const local = zip.readUInt32LE(at + 42)
    at += 46 + nameLen + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32)
    if (!wanted.has(name)) continue
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28)
    const data = zip.subarray(start, start + size)
    if (method === 0) out.set(name, Buffer.from(data))
    else if (method === 8) out.set(name, inflateRawSync(data))
    else throw new Error(`unsupported compression in ${name}`)
  }
  return out
}

async function main() {
  if (process.platform !== "win32") return
  const missing = CONPTY_ARCHES.some((arch) =>
    Object.keys(ENTRIES(arch)).some((f) => !existsSync(path.join(vendor, arch, f))),
  )
  if (!missing) return
  console.log(`fetching Microsoft ConPTY ${CONPTY_VERSION} from nuget.org`)
  const res = await fetch(URL)
  if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`)
  const pkg = Buffer.from(await res.arrayBuffer())
  const sha = createHash("sha256").update(pkg).digest("hex")
  if (sha !== CONPTY_SHA256) throw new Error(`checksum mismatch: expected ${CONPTY_SHA256}, got ${sha}`)
  const wanted = new Set(CONPTY_ARCHES.flatMap((arch) => Object.values(ENTRIES(arch))))
  const files = unzip(pkg, wanted)
  for (const arch of CONPTY_ARCHES) {
    mkdirSync(path.join(vendor, arch), { recursive: true })
    for (const [file, entry] of Object.entries(ENTRIES(arch))) {
      const data = files.get(entry)
      if (!data) throw new Error(`${entry} is missing from the package`)
      writeFileSync(path.join(vendor, arch, file), data)
    }
  }
  writeFileSync(
    path.join(vendor, "NOTICE.txt"),
    `Microsoft.Windows.Console.ConPTY ${CONPTY_VERSION} (https://www.nuget.org/packages/Microsoft.Windows.Console.ConPTY)\n` +
      `from https://github.com/microsoft/terminal, MIT License, Copyright (c) Microsoft Corporation.\n`,
  )
  console.log(`saved to ${path.relative(root, vendor)}`)
}

try {
  await main()
} catch (e) {
  const message = `could not fetch Microsoft ConPTY: ${(e as Error).message}`
  if (!optional) {
    console.error(message)
    process.exit(1)
  }
  console.warn(
    `${message}\narco will run Windows sessions on Bun's built-in console until \`bun run fetch-conpty\` succeeds.`,
  )
}
