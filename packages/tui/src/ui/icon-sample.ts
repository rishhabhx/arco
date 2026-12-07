/** a line of arco's icons in one set, as its screens use them: Settings' Display card and the font screen compare sets with it. */
import { C } from "./theme.ts"
import { fileLeadIn, iconIn, type IconName, type IconStyle } from "./icons.ts"

export interface SampleSeg {
  text: string
  fg: string
}

export function iconSample(set: IconStyle): SampleSeg[] {
  const i = (n: IconName) => iconIn(set, n)
  const lead = (n: IconName) => (i(n) ? `${i(n)} ` : "")
  return [
    { text: `${i("check")} `, fg: C.green },
    { text: `${i("cross")} `, fg: C.red },
    { text: `${i("alert")} ${i("waiting")} `, fg: C.yellow },
    {
      text: ` ${lead("group")}demo  ${lead("branch")}arco/fix-login  ${fileLeadIn(set, "app.ts")}app.ts`,
      fg: C.accent,
    },
    { text: `  ${i("views")}2  ${lead("external")}VS Code`, fg: C.purple },
  ]
}
