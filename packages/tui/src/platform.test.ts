import { expect, test } from "bun:test"

test("opentui embedded terminal (ghostty vt) loads on this platform", async () => {
  const { EmbeddedTerminalRenderable } = await import("@opentui/core")
  const { createTestRenderer } = await import("@opentui/core/testing")
  const setup = await createTestRenderer({ width: 40, height: 8 })
  try {
    const t = new EmbeddedTerminalRenderable(setup.renderer, { width: 30, height: 4 })
    setup.renderer.root.add(t)
    t.write("hello \x1b[1;32mworld\x1b[0m\r\n")
    await setup.renderOnce()
    expect(t.screen().text).toContain("hello world")
  } finally {
    setup.renderer.destroy()
  }
})
