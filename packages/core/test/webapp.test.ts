/** the web app's files as arco serve answers them: a route gets the page, nothing outside the build is served. */
import { afterAll, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { CSP, webAppResponse } from "../src/remote/webapp.ts"

const root = mkdtempSync(path.join(os.tmpdir(), "arco-webapp-"))
const dir = path.join(root, "arco-web")
mkdirSync(path.join(dir, "assets"), { recursive: true })
writeFileSync(path.join(dir, "index.html"), "<!doctype html><title>arco</title>")
writeFileSync(path.join(dir, "assets", "index-abc.js"), "console.log(1)")
writeFileSync(path.join(root, "secret.txt"), "not served")

afterAll(() => rmSync(root, { recursive: true, force: true }))

test("the page, its hashed assets cached for good, and the app's routes answered with the page", async () => {
  const page = webAppResponse("/", dir)!
  expect(await page.text()).toContain("<title>arco</title>")
  expect(page.headers.get("content-type")).toStartWith("text/html")
  expect(page.headers.get("cache-control")).toBe("no-cache")
  expect(page.headers.get("content-security-policy")).toBe(CSP)

  const js = webAppResponse("/assets/index-abc.js", dir)!
  expect(js.headers.get("content-type")).toStartWith("text/javascript")
  expect(js.headers.get("cache-control")).toContain("immutable")

  expect(await webAppResponse("/s/h_1/s_2", dir)!.text()).toContain("<title>arco</title>")
})

test("a missing file is missing, and nothing outside the build is reachable", () => {
  expect(webAppResponse("/assets/nope.js", dir)).toBeNull()
  expect(webAppResponse("/../secret.txt", dir)).toBeNull()
  expect(webAppResponse("/..%2fsecret.txt", dir)).toBeNull()
  expect(webAppResponse("/%E0%A4%A", dir)).toBeNull()
})
