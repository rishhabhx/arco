/**
 * handing a task to another agent: the new agent starts in the same worktree, on the same branch,
 * with a prompt that tells it what the task is, what was already changed, and where the previous
 * agent stopped. nothing is summarized by a model; the prompt only carries facts arco has.
 */

/** lines that are only terminal chrome (box drawing, rules, blank). */
const CHROME = /^[\s│┃╹╻▀▄─━═║╭╮╰╯┌┐└┘├┤┬┴┼|·•]*$/

/** the end of a terminal screen, without empty lines and chrome, capped in lines and characters. */
export function screenTail(screen: string, maxLines = 30, maxChars = 2500): string {
  const lines = screen
    .split("\n")
    .map((l) => l.trimEnd())
    .filter((l) => !CHROME.test(l))
  let tail = lines.slice(-maxLines).join("\n")
  if (tail.length > maxChars) tail = tail.slice(-maxChars).replace(/^[^\n]*\n/, "")
  return tail
}

export interface HandoffFacts {
  /** the previous agent, as people know it ("Claude Code"). */
  fromLabel: string
  task: string
  /** why it stopped, if arco knows ("it hit its usage limit"). */
  reason: string | null
  /** the commit the changes are measured from, and the changed files ("M src/a.ts"). */
  base: string | null
  changes: string[]
  screen: string
  note: string | null
  /** the previous agent's whole conversation, written into the worktree (a path relative to it), when arco read one. */
  conversation?: { rel: string; entries: number } | null
  /** conversations from before that one (the task changed hands more than once), oldest first. */
  earlier?: string[]
}

export function handoffPrompt(f: HandoffFacts): string {
  const parts = [
    `You are taking over a coding task that another agent (${f.fromLabel}) was working on in this worktree${f.reason ? `; ${f.reason}` : ""}.`,
    `The task:\n${f.task.trim()}`,
  ]
  if (f.conversation) {
    const before = f.earlier?.length
      ? ` It went on from an earlier conversation, in ${f.earlier.map((e) => `\`${e}\``).join(" and ")}: read that too where you need how the work began.`
      : ""
    parts.push(
      `Its whole conversation so far (${f.conversation.entries} messages: every request, answer and tool call, long output cut short) is in \`${f.conversation.rel}\`. Read all of it before you change anything: it is your memory of this task, what was asked, decided, tried and done.${before}`,
    )
  }
  if (f.base) {
    const shown = f.changes.slice(0, 60)
    parts.push(
      shown.length
        ? `Its changes so far, compared with ${f.base.slice(0, 12)}:\n${shown.join("\n")}${f.changes.length > shown.length ? `\n…and ${f.changes.length - shown.length} more` : ""}\nRead them with \`git status\` and \`git diff ${f.base.slice(0, 12)}\` before you change anything.`
        : `It hasn't changed any files yet (compared with ${f.base.slice(0, 12)}).`,
    )
  }
  const tail = screenTail(f.screen)
  if (tail) parts.push(`The end of its terminal, for context:\n---\n${tail}\n---`)
  if (f.note?.trim()) parts.push(`A note from the person handing it over: ${f.note.trim()}`)
  parts.push("Continue the task from where it stopped. Keep the work that is already done; don't start over.")
  return parts.join("\n\n")
}
