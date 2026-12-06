/**
 * Antigravity conversations as agy keeps them, for tests: steps in a transcript, and the workspace
 * (the only record of the conversation's folder) as a file URI in a protobuf blob in its store.
 */
import path from "node:path"
import { mkdirSync, writeFileSync } from "node:fs"
import { pathToFileURL } from "node:url"
import { Database } from "bun:sqlite"

/** A varint, as protobuf writes lengths. */
function varint(n: number): number[] {
  const out: number[] = []
  while (n >= 0x80) {
    out.push((n & 0x7f) | 0x80)
    n >>>= 7
  }
  return [...out, n]
}

/** The transcript's path for a conversation under agy's home (<gemini>/antigravity-cli). */
export function agyTranscriptPath(home: string, id: string): string {
  return path.join(home, "brain", id, ".system_generated", "logs", "transcript_full.jsonl")
}

/** Writes a conversation; with `cwd` null its store isn't written, so its folder is unknown. */
export function writeAgyConversation(home: string, id: string, cwd: string | null, steps: object[]) {
  const file = agyTranscriptPath(home, id)
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, steps.map((s) => JSON.stringify(s)).join("\n") + "\n")
  if (!cwd) return
  mkdirSync(path.join(home, "conversations"), { recursive: true })
  const db = new Database(path.join(home, "conversations", `${id}.db`))
  db.run("create table trajectory_metadata_blob (id integer primary key, data blob)")
  const uri = Buffer.from(pathToFileURL(cwd).href + "/")
  const inner = Buffer.concat([Buffer.from([0x0a, ...varint(uri.length)]), uri, Buffer.from([0x10, 0x01])])
  db.run("insert into trajectory_metadata_blob (data) values (?)", [
    Buffer.concat([Buffer.from([0x12, ...varint(inner.length)]), inner]),
  ])
  db.close()
}

/** A step the user typed, wrapped the way agy writes it. */
export function agyAsk(text: string, at: string, source = "USER_EXPLICIT") {
  return {
    step_index: 0,
    source,
    type: "USER_INPUT",
    status: "DONE",
    created_at: at,
    content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is now.\n</ADDITIONAL_METADATA>`,
  }
}

/** A model step: its token counts (input without cache reads) and the tools it called. */
export function agyReply(
  at: string,
  tokens: { input: number; cacheRead: number; output: number },
  tools: string[] = [],
  model = "gemini-4-hydrogen-low",
) {
  return {
    step_index: 1,
    source: "MODEL",
    type: "PLANNER_RESPONSE",
    status: "DONE",
    created_at: at,
    model,
    input_tokens: tokens.input,
    cache_read_tokens: tokens.cacheRead,
    output_tokens: tokens.output,
    tool_calls: tools.map((name) => ({ name })),
  }
}
