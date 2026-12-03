/** The dashboard's framed sections: a rounded border with the title in it, a key hint at the bottom. */
import { C } from "./theme.ts"

/** Columns a card takes beyond its contents: the border and one cell of padding on each side. */
export const CARD_CHROME = 4

export function Card(p: { title: string; hint?: string; width: number | "100%"; grow?: boolean; accent?: boolean; children: any }) {
  return (
    <box
      border
      borderStyle="rounded"
      borderColor={p.accent ? C.accent : C.border}
      title={` ${p.title} `}
      titleColor={C.text}
      titleAlignment="left"
      bottomTitle={p.hint ? ` ${p.hint} ` : undefined}
      bottomTitleAlignment="right"
      width={p.width}
      flexGrow={p.grow ? 1 : 0}
      flexShrink={0}
      flexDirection="column"
      paddingLeft={1}
      paddingRight={1}
    >
      {p.children}
    </box>
  )
}
