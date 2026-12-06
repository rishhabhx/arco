/** what every screen with an embedded terminal uses: the renderer it draws on, and the key that leaves typing. */
import type { KeyEvent, createCliRenderer } from "@opentui/core"

export type Renderer = Awaited<ReturnType<typeof createCliRenderer>>

/** Ctrl+]: back from typing into a terminal to the screen's own keys. */
export const isDetachKey = (key: KeyEvent) => key.raw === "\x1d" || (key.ctrl && key.name === "]")
