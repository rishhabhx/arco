/** the web app's files, from a folder given any way: absolute, or relative with forward slashes (on Windows too). */
import { afterAll, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { webAppResponse } from "../src/remote/webapp.ts"

const tmp = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "arco-webfiles-")))
mkdirSync(path.join(tmp, "app", "assets"), { recursive: true })
writeFileSync(path.join(tmp, "app", "index.html"), "<!doctype html>page")
writeFileSync(path.join(tmp, "app", "assets", "a.js"), "js")
afterAll(() => rmSync(tmp, { recursive: true, force: true }))

test("a relative folder with forward slashes serves its files and the app's routes", async () => {
  const rel = path.relative(process.cwd(), path.join(tmp, "app")).split(path.sep).join("/")
  expect(await webAppResponse("/", rel)?.text()).toBe("<!doctype html>page")
  expect(await webAppResponse("/t/x/y", rel)?.text()).toBe("<!doctype html>page")
  expect(await webAppResponse("/assets/a.js", rel)?.text()).toBe("js")
  expect(webAppResponse("/../secret.txt", rel)).toBeNull()
})
