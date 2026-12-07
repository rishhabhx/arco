/**
 * arco's font: a zip read in memory (stored and deflated entries), the font installed from its download only when the
 * checksum matches (and not again once there), and Windows Terminal's settings given it as the default font, a copy
 * kept first; a settings file with comments is read but never rewritten. the dashboard's offer of the font: due while
 * it isn't installed, a week's wait after "not now", never after "don't ask again"; and what the font replaced (the
 * terminal's font and arco's icons) put back.
 */
import { afterAll, expect, test } from "bun:test"
import path from "node:path"
import os from "node:os"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createHash } from "node:crypto"
import { deflateRawSync } from "node:zlib"
import { readZip } from "../src/platform/zip.ts"
import {
  ARCO_FONT,
  answerFontOffer,
  FONT_LATER_MS,
  fontBefore,
  fontInstalled,
  fontOfferDue,
  installFont,
  restoreFont,
  terminalFontFace,
  useFontInWindowsTerminal,
} from "../src/platform/font.ts"
import { loadUserConfig, saveDisplay } from "../src/platform/config.ts"

const tmp = mkdtempSync(path.join(os.tmpdir(), "arco-font-"))
// what arco remembers about its font (font.json) and its icons (config.toml) go here, never in ~/.arco.
const home = path.join(tmp, "home")
const wasHome = process.env.ARCO_HOME
process.env.ARCO_HOME = home
afterAll(() => {
  if (wasHome === undefined) delete process.env.ARCO_HOME
  else process.env.ARCO_HOME = wasHome
  rmSync(tmp, { recursive: true, force: true })
})

/** a zip archive of these files: deflated, or stored as they are. */
function zip(files: { name: string; data: Buffer; deflate?: boolean }[]): Buffer {
  const parts: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  for (const f of files) {
    const body = f.deflate ? deflateRawSync(f.data) : f.data
    const name = Buffer.from(f.name)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(f.deflate ? 8 : 0, 8)
    local.writeUInt32LE(body.length, 18)
    local.writeUInt32LE(f.data.length, 22)
    local.writeUInt16LE(name.length, 26)
    const entry = Buffer.alloc(46)
    entry.writeUInt32LE(0x02014b50, 0)
    entry.writeUInt16LE(20, 4)
    entry.writeUInt16LE(20, 6)
    entry.writeUInt16LE(f.deflate ? 8 : 0, 10)
    entry.writeUInt32LE(body.length, 20)
    entry.writeUInt32LE(f.data.length, 24)
    entry.writeUInt16LE(name.length, 28)
    entry.writeUInt32LE(offset, 42)
    parts.push(local, name, body)
    central.push(entry, name)
    offset += 30 + name.length + body.length
  }
  const dir = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(files.length, 8)
  end.writeUInt16LE(files.length, 10)
  end.writeUInt32LE(dir.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...parts, dir, end])
}

test("a zip's entries, stored and deflated, read in memory", () => {
  const big = Buffer.from("glyphs ".repeat(5000))
  const z = zip([
    { name: "a/readme.txt", data: Buffer.from("hello") },
    { name: "a/ttf/font.ttf", data: big, deflate: true },
  ])
  const entries = readZip(z)
  expect(entries.map((e) => e.name)).toEqual(["a/readme.txt", "a/ttf/font.ttf"])
  expect(entries[0]!.data().toString()).toBe("hello")
  expect(entries[1]!.data().equals(big)).toBe(true)
  expect(() => readZip(Buffer.from("not a zip at all, just some bytes"))).toThrow("not a zip archive")
})

test("the font installs from its download when the checksum matches, and only once", async () => {
  const release = zip([
    { name: "OpenMonoNerd-1.001/OFL.txt", data: Buffer.from("SIL Open Font License") },
    ...ARCO_FONT.styles.map((s) => ({
      name: `OpenMonoNerd-1.001/ttf/${s.file}`,
      data: Buffer.from(`font ${s.name}`),
      deflate: true,
    })),
  ])
  const sha256 = createHash("sha256").update(release).digest("hex")
  let downloads = 0
  const server = Bun.serve({
    port: 0,
    fetch: () => {
      downloads++
      return new Response(new Uint8Array(release))
    },
  })
  try {
    const url = `http://127.0.0.1:${server.port}/OpenMonoNerd.zip`
    // a download that isn't the expected file installs nothing.
    const wrong = path.join(tmp, "wrong")
    await expect(installFont({ url, sha256: "0".repeat(64), dir: wrong, icons: false })).rejects.toMatchObject({
      reason: "checksum_mismatch",
    })
    expect(fontInstalled([wrong])).toBeNull()

    const dir = path.join(tmp, "fonts")
    const done = await installFont({ url, sha256, dir, icons: false })
    expect(done.already).toBe(false)
    expect(done.files.map((f) => path.basename(f))).toEqual(ARCO_FONT.styles.map((s) => s.file))
    expect(readFileSync(path.join(dir, "OpenMonoNerd-Bold.ttf"), "utf8")).toBe("font OpenMono Nerd Bold")
    expect(readFileSync(path.join(dir, "OpenMono-OFL.txt"), "utf8")).toBe("SIL Open Font License")
    expect(fontInstalled([dir])).toBe(path.join(dir, "OpenMonoNerd-Regular.ttf"))
    // there already: nothing is downloaded again.
    const before = downloads
    expect((await installFont({ url, sha256, dir, icons: false })).already).toBe(true)
    expect(downloads).toBe(before)
  } finally {
    server.stop(true)
  }
})

test("Windows Terminal gets the font as its default, its settings kept first; one with comments is only read", () => {
  const file = path.join(tmp, "settings.json")
  const original = JSON.stringify(
    { profiles: { defaults: { font: { face: "Cascadia Mono", size: 11 } }, list: [] } },
    null,
    4,
  )
  writeFileSync(file, original)
  const r = useFontInWindowsTerminal(file)
  expect(r.before).toBe("Cascadia Mono")
  expect(readFileSync(r.backup, "utf8")).toBe(original)
  const now = JSON.parse(readFileSync(file, "utf8"))
  expect(now.profiles.defaults.font).toEqual({ face: ARCO_FONT.family, size: 11 })
  expect(terminalFontFace(file)).toBe(ARCO_FONT.family)

  const commented = path.join(tmp, "commented.json")
  const text = `// my settings\n{\n  "profiles": { "defaults": { "font": { "face": "Fira Code" } }, }, /* keep */\n}\n`
  writeFileSync(commented, text)
  expect(terminalFontFace(commented)).toBe("Fira Code")
  expect(() => useFontInWindowsTerminal(commented)).toThrow("has comments")
  expect(readFileSync(commented, "utf8")).toBe(text)
  expect(existsSync(`${commented}.arco-backup`)).toBe(false)
})

test("the font is offered while it isn't installed: again a week after not now, never after don't ask again", () => {
  const now = 1_000_000_000_000
  expect(fontOfferDue(now, true)).toBe(false)
  expect(fontOfferDue(now, false)).toBe(true)
  answerFontOffer("later", now)
  expect(fontOfferDue(now + 60_000, false)).toBe(false)
  expect(fontOfferDue(now + FONT_LATER_MS + 1, false)).toBe(true)
  answerFontOffer("never", now)
  expect(fontOfferDue(now + 10 * FONT_LATER_MS, false)).toBe(false)
})

test("what the font replaced is put back: the terminal's font (only that setting) and arco's icons", async () => {
  rmSync(path.join(home, "font.json"), { force: true })
  saveDisplay({ ...loadUserConfig().display, icons: "plain" })
  const file = path.join(tmp, "restore.json")
  writeFileSync(
    file,
    JSON.stringify({ profiles: { defaults: { font: { face: "Cascadia Mono", size: 12 } }, list: [] } }, null, 4),
  )
  // installed already (a folder with its files): installing again only turns the Nerd Font icons on.
  const dir = path.join(tmp, "installed")
  mkdirSync(dir, { recursive: true })
  for (const st of ARCO_FONT.styles) writeFileSync(path.join(dir, st.file), "font")
  expect((await installFont({ dir })).already).toBe(true)
  expect(loadUserConfig().display.icons).toBe("nerd")
  useFontInWindowsTerminal(file)
  expect(fontBefore()).toEqual({ icons: "plain", file, face: "Cascadia Mono" })
  // a setting changed since stays as it is.
  const changed = JSON.parse(readFileSync(file, "utf8"))
  changed.profiles.defaults.opacity = 90
  writeFileSync(file, JSON.stringify(changed, null, 4))

  expect(restoreFont()).toEqual({ face: "Cascadia Mono", icons: "plain", file })
  const now = JSON.parse(readFileSync(file, "utf8"))
  expect(now.profiles.defaults).toEqual({ font: { face: "Cascadia Mono", size: 12 }, opacity: 90 })
  expect(loadUserConfig().display.icons).toBe("plain")
  expect(fontBefore()).toBeNull()
  expect(() => restoreFont()).toThrow("hasn't changed")

  // a terminal that had no font of its own gets none again.
  const bare = path.join(tmp, "bare.json")
  writeFileSync(bare, JSON.stringify({ profiles: { defaults: {}, list: [] } }))
  useFontInWindowsTerminal(bare)
  expect(terminalFontFace(bare)).toBe(ARCO_FONT.family)
  restoreFont()
  expect(JSON.parse(readFileSync(bare, "utf8")).profiles.defaults).toEqual({})
})
