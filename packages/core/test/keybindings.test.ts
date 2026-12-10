import { afterAll, expect, test } from "bun:test"
import path from "node:path"
import os from "node:os"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { KEY_COMMANDS, keyIs, type KeyLike, loadKeymap, parseKey } from "../src/platform/keybindings.ts"

const dir = mkdtempSync(path.join(os.tmpdir(), "arco-keys-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))
const file = (v: unknown) => {
  const f = path.join(dir, `${Math.random().toString(36).slice(2)}.json`)
  writeFileSync(f, typeof v === "string" ? v : JSON.stringify(v))
  return f
}
const press = (name: string, mods: Partial<KeyLike> = {}): KeyLike => ({
  name,
  ctrl: false,
  shift: false,
  meta: false,
  option: false,
  sequence: name.length === 1 ? (mods.shift ? name.toUpperCase() : name) : "",
  preventDefault() {},
  stopPropagation() {},
  ...mods,
})

test("keys are read as written: modifiers, capitals, names and single characters", () => {
  expect(parseKey("ctrl+shift+k")).toEqual({ name: "k", ctrl: true, shift: true, alt: false, char: false })
  expect(parseKey("R")).toEqual({ name: "r", ctrl: false, shift: true, alt: false, char: false })
  expect(parseKey("alt+Enter")).toEqual({ name: "return", ctrl: false, shift: false, alt: true, char: false })
  expect(parseKey("<")).toEqual({ name: "<", ctrl: false, shift: false, alt: false, char: true })
  expect(parseKey("ctrl++")).toEqual({ name: "+", ctrl: true, shift: false, alt: false, char: false })
  expect(parseKey("hyper+k")).toBeNull()
  expect(parseKey("")).toBeNull()
  expect(keyIs(press("r", { shift: true }), parseKey("R")!)).toBe(true)
  expect(keyIs(press("r"), parseKey("R")!)).toBe(false)
  expect(keyIs(press(",", { sequence: "<", shift: true }), parseKey("<")!)).toBe(true)
  // every default can be read, and no two names in one place share a default.
  for (const c of KEY_COMMANDS) for (const k of c.keys) expect(parseKey(k)).not.toBeNull()
  const seen = new Set<string>()
  for (const c of KEY_COMMANDS)
    for (const k of c.keys) {
      const key = `${c.context} ${k}`
      expect(seen.has(key)).toBe(false)
      seen.add(key)
    }
})

test("with no file, keys are as they are", () => {
  const km = loadKeymap(path.join(dir, "missing.json"))
  expect(km.warnings).toEqual([])
  const k = press("m")
  expect(km.remap("dashboard", k)).toBe(k)
  expect(km.keysOf("session.merge")).toEqual(["m"])
})

test("a moved key does its name's work; the default it left does nothing; null takes a key away", () => {
  const km = loadKeymap(
    file({ "session.merge": "ctrl+m", "session.remove": null, "dashboard.findSession": ["ctrl+k", "ctrl+p"] }),
  )
  expect(km.warnings).toEqual([])
  // ctrl+m is read as m, the merge key the dashboard knows.
  const m = km.remap("dashboard", press("m", { ctrl: true }))!
  expect(m).toMatchObject({ name: "m", ctrl: false, shift: false })
  // m on its own no longer merges.
  expect(km.remap("dashboard", press("m"))).toBeNull()
  // x removes nothing now.
  expect(km.remap("dashboard", press("x"))).toBeNull()
  // ctrl+p finds a session too, and ctrl+k still does.
  expect(km.remap("dashboard", press("p", { ctrl: true }))).toMatchObject({ name: "k", ctrl: true })
  expect(km.remap("dashboard", press("k", { ctrl: true }))).toMatchObject({ name: "k", ctrl: true })
  // other keys, and other places, are as they were.
  const d = press("d")
  expect(km.remap("dashboard", d)).toBe(d)
  const e = press("e")
  expect(km.remap("chat.pick", e)).toBe(e)
  expect(km.keysOf("session.merge")).toEqual(["ctrl+m"])
  expect(km.keysOf("session.remove")).toEqual([])
  // stopping the key it became stops the one pressed.
  let stopped = false
  const k = press("m", { ctrl: true, stopPropagation: () => (stopped = true) })
  km.remap("dashboard", k)!.stopPropagation()
  expect(stopped).toBe(true)
})

test("what's wrong in the file is said, and the rest applies", () => {
  expect(loadKeymap(file("{ nope")).warnings[0]).toContain("isn't valid JSON")
  expect(loadKeymap(file([1])).warnings[0]).toContain("isn't a JSON object")
  const km = loadKeymap(
    file({
      "no.such": "x",
      "session.stop": "hyper+s",
      "chat.find": "g",
      "session.sync": 5,
      // M is session.sync's: merge takes it, and sync's is said to be lost.
      "session.merge": "M",
    }),
  )
  expect(km.warnings).toEqual(
    expect.arrayContaining([
      expect.stringContaining("no key named no.such"),
      expect.stringContaining('can\'t read the key "hyper+s"'),
      expect.stringContaining("chat.find needs ctrl or alt"),
      expect.stringContaining("session.sync takes a key"),
      expect.stringContaining("session.sync doesn't get it"),
    ]),
  )
  expect(km.remap("dashboard", press("m", { shift: true }))).toMatchObject({ name: "m", shift: false })
  // keys that couldn't be used leave the name its own.
  const f = press("f", { ctrl: true })
  expect(km.remap("chat", f)).toBe(f)
  expect(km.keysOf("chat.find")).toEqual(["ctrl+f"])
  expect(km.keysOf("session.stop")).toEqual(["s"])
})
