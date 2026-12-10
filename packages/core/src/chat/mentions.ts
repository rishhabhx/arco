/**
 * what a chat message mentions: @ a file or a session, # a pull request. the message is shown as it was written; the
 * agent is given it with a note of what each mention is (the file's path, the session's state and folder, the pull
 * request's title and branch), so it can read or act on it without asking.
 */

/** what each kind of mention is, as the daemon looks it up; null: not one. */
export interface MentionLookups {
  session(id: string): string | null
  file(rel: string): string | null
  pr(n: number): Promise<string | null>
}

/** the mentions in a message, in order, each once. */
export function mentionsIn(text: string): { at: string[]; prs: number[] } {
  const at = new Set<string>()
  const prs = new Set<number>()
  for (const m of text.matchAll(/(?:^|\s)@([^\s@#]+)/g)) at.add(m[1]!.replace(/[.,;:!?)]+$/, ""))
  for (const m of text.matchAll(/(?:^|\s)#(\d+)\b/g)) prs.add(Number(m[1]))
  return { at: [...at].filter(Boolean), prs: [...prs] }
}

/** the message as the agent is given it: as written, then what each mention is. */
export async function expandMentions(text: string, look: MentionLookups): Promise<string> {
  const { at, prs } = mentionsIn(text)
  const notes: string[] = []
  for (const name of at) {
    const said = look.session(name) ?? look.file(name)
    if (said) notes.push(`- @${name}: ${said}`)
  }
  for (const n of prs) {
    const said = await look.pr(n).catch(() => null)
    if (said) notes.push(`- #${n}: ${said}`)
  }
  if (!notes.length) return text
  return `${text}\n\n[arco: what this message mentions]\n${notes.join("\n")}`
}
