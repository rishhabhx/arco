/** the web app writes numbers the same on every machine, whatever the browser's locale. */
import { expect, test } from "bun:test"
import { compactCount } from "../../../apps/web/src/lib/format.ts"

test("counts are short and in the app's own words, not the machine's locale", () => {
  expect(compactCount(2_664_000_000)).toBe("2.66B")
  expect(compactCount(108_400)).toBe("108K")
  expect(compactCount(12_345)).toBe("12.3K")
  expect(compactCount(950)).toBe("950")
})
