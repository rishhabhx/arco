/**
 * comments on a thread's changes, line by line, kept on this device until they're added to a message for the
 * agent: one message that names each file and line, with the code it's about.
 */
import { Trash2 } from "lucide-react"
import { useState } from "react"
import { Button } from "../../ui/button.tsx"

export interface LineComment {
  id: string
  path: string
  /** the line in the new file, or the old one for a removed line. */
  line: number
  side: "new" | "old"
  code: string
  text: string
}

export const lineKey = (path: string, side: "new" | "old", line: number) => `${path}\u0000${side}\u0000${line}`

/** the message the comments become. */
export function commentsMessage(list: LineComment[]): string {
  const parts = list.map((c) => {
    const where = `${c.path}:${c.line}${c.side === "old" ? " (removed line)" : ""}`
    const code = c.code.trim() ? `\n  \`${c.code.trim().slice(0, 160)}\`` : ""
    return `- ${where}${code}\n  ${c.text.trim().replace(/\n/g, "\n  ")}`
  })
  return `Comments on your changes:\n\n${parts.join("\n")}\n`
}

export function CommentRow({ c, onRemove }: { c: LineComment; onRemove: () => void }) {
  return (
    <tr>
      <td colSpan={4} className="px-3 py-1">
        <div className="flex items-start gap-2 rounded-md border bg-card px-3 py-2 font-sans text-[13px] shadow-xs">
          <p className="min-w-0 flex-1 whitespace-pre-wrap">{c.text}</p>
          <Button variant="ghost" size="icon-sm" onClick={onRemove} aria-label="Remove comment">
            <Trash2 />
          </Button>
        </div>
      </td>
    </tr>
  )
}

export function CommentEditor({ onSave, onCancel }: { onSave: (text: string) => void; onCancel: () => void }) {
  const [text, setText] = useState("")
  const save = () => text.trim() && onSave(text)
  return (
    <tr>
      <td colSpan={4} className="px-3 py-1.5">
        <div className="rounded-md border border-ring/60 bg-card p-2 font-sans">
          <textarea
            autoFocus
            rows={2}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) save()
              if (e.key === "Escape") onCancel()
            }}
            placeholder="What should change here?"
            className="w-full resize-none bg-transparent text-[13px] outline-none"
          />
          <div className="flex justify-end gap-1.5">
            <Button variant="ghost" size="xs" onClick={onCancel}>
              Cancel
            </Button>
            <Button variant="primary" size="xs" disabled={!text.trim()} onClick={save}>
              Comment
            </Button>
          </div>
        </div>
      </td>
    </tr>
  )
}
