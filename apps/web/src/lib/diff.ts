/** a unified diff (git's) as files of hunks of lines, with old and new line numbers. */
export interface DiffLine {
  kind: "add" | "del" | "ctx" | "meta"
  text: string
  old: number | null
  new: number | null
}
export interface DiffHunk {
  header: string
  lines: DiffLine[]
}
export interface DiffFile {
  path: string
  oldPath: string | null
  status: "added" | "deleted" | "modified" | "renamed" | "binary"
  hunks: DiffHunk[]
  plus: number
  minus: number
}

export function parseDiff(patch: string): DiffFile[] {
  const files: DiffFile[] = []
  let f: DiffFile | null = null
  let h: DiffHunk | null = null
  let o = 0
  let n = 0
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) {
      const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line)
      f = { path: m?.[2] ?? line.slice(11), oldPath: null, status: "modified", hunks: [], plus: 0, minus: 0 }
      files.push(f)
      h = null
      continue
    }
    if (!f) continue
    if (!h) {
      if (line.startsWith("new file")) f.status = "added"
      else if (line.startsWith("deleted file")) f.status = "deleted"
      else if (line.startsWith("rename from ")) {
        f.status = "renamed"
        f.oldPath = line.slice(12)
      } else if (line.startsWith("Binary files")) f.status = "binary"
      else if (line.startsWith("+++ ") && line !== "+++ /dev/null") f.path = line.slice(4).replace(/^b\//, "")
    }
    const hm = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(line)
    if (hm) {
      h = { header: line.slice(0, line.indexOf("@@", 2) + 2) + (hm[3] ? ` ${hm[3].trim()}` : ""), lines: [] }
      f.hunks.push(h)
      o = Number(hm[1])
      n = Number(hm[2])
      continue
    }
    if (!h) continue
    if (line.startsWith("+")) {
      h.lines.push({ kind: "add", text: line.slice(1), old: null, new: n++ })
      f.plus++
    } else if (line.startsWith("-")) {
      h.lines.push({ kind: "del", text: line.slice(1), old: o++, new: null })
      f.minus++
    } else if (line.startsWith("\\")) h.lines.push({ kind: "meta", text: line, old: null, new: null })
    else if (line.startsWith(" ") || line === "") h.lines.push({ kind: "ctx", text: line.slice(1), old: o++, new: n++ })
  }
  // a trailing empty context line is the patch's own last newline.
  for (const file of files) {
    const last = file.hunks[file.hunks.length - 1]
    const tail = last?.lines[last.lines.length - 1]
    if (tail?.kind === "ctx" && tail.text === "") last!.lines.pop()
  }
  return files
}
