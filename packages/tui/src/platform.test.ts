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

test("an embedded terminal draws with the outer terminal's palette and default colours", async () => {
  const { EmbeddedTerminalRenderable } = await import("@opentui/core")
  const { createTestRenderer } = await import("@opentui/core/testing")
  const { oscColor, paletteSequences } = await import("./palette.ts")
  expect(oscColor("#AbC")).toBe("rgb:aa/bb/cc")
  expect(oscColor("#123456")).toBe("rgb:12/34/56")
  expect(oscColor("rgb(1,2,3)")).toBe(null)

  const setup = await createTestRenderer({ width: 40, height: 4 })
  try {
    const t = new EmbeddedTerminalRenderable(setup.renderer, { width: 30, height: 2 })
    setup.renderer.root.add(t)
    const palette: (string | null)[] = Array.from({ length: 16 }, () => null)
    palette[6] = "#123456"
    t.write(paletteSequences({ palette, defaultForeground: "#abcdef", defaultBackground: "#102030" }))
    t.write("\x1b[36mcyan\x1b[0m plain \x1b[38;2;255;0;0mred\x1b[0m")
    await setup.renderOnce()
    const spans = setup.captureSpans().lines[0]!.spans
    const hex = (c: { r: number; g: number; b: number }) => "#" + [c.r, c.g, c.b].map((v) => Math.round(v * 255).toString(16).padStart(2, "0")).join("")
    const span = (text: string) => spans.find((s) => s.text.includes(text))!
    expect(hex(span("cyan").fg)).toBe("#123456") // palette colour: the outer terminal's
    expect(hex(span("plain").fg)).toBe("#abcdef") // default text colour
    expect(hex(span("plain").bg)).toBe("#102030") // default background
    expect(hex(span("red").fg)).toBe("#ff0000") // truecolor: exactly as sent
  } finally {
    setup.renderer.destroy()
  }
})
