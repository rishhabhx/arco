import { expect, test } from "bun:test"
import type { ChatItem } from "@arco/core/chat/types"
import { findMatches, historyOf, mentionAt, rowsOf, splitBlocks } from "../src/ui/chat/logic.ts"

const tool = (id: string, name = "Bash", status: "running" | "done" | "failed" = "done"): ChatItem => ({
  kind: "tool",
  id,
  at: 0,
  name,
  title: `${name} ${id}`,
  status,
  output: null,
})
const user = (id: string, text: string, extra: Partial<ChatItem> = {}): ChatItem =>
  ({ kind: "user", id, at: 0, text, ...extra }) as ChatItem
const said = (id: string, text: string): ChatItem => ({
  kind: "assistant",
  id,
  at: 0,
  text,
  streaming: false,
  agent: "claude",
  model: null,
})

test("a reply is cut into blocks at blank lines, never inside fenced code", () => {
  expect(splitBlocks("one\n\ntwo\nlines\n\n\nthree")).toEqual(["one", "two\nlines", "\nthree"])
  expect(splitBlocks("intro\n\n```ts\nconst a = 1\n\nconst b = 2\n```\n\nafter")).toEqual([
    "intro",
    "```ts\nconst a = 1\n\nconst b = 2\n```",
    "after",
  ])
  // a fence still open (being written) keeps the rest in one block.
  expect(splitBlocks("a\n\n```\nx\n\ny")).toEqual(["a", "```\nx\n\ny"])
  // link references and footnotes reach across blocks: whole.
  const refs = "see [x][1]\n\n[1]: https://example.com"
  expect(splitBlocks(refs)).toEqual([refs])
  expect(splitBlocks("")).toEqual([""])
  // the blocks put back together are the text.
  const t = "# h\n\npara one\n\n- a\n- b\n\n```\ncode\n\nmore\n```\n\nend"
  expect(splitBlocks(t).join("\n\n")).toBe(t)
})

test("tool calls in a row fold into one row; open ones don't; zen leaves them out", () => {
  const items = [user("u", "go"), tool("t1"), tool("t2", "Edit"), tool("t3", "Edit", "running"), said("a", "done")]
  const rows = rowsOf(items, { zen: false, open: new Set() })
  expect(rows.map((r) => r.type)).toEqual(["item", "group", "item"])
  const g = rows[1] as Extract<(typeof rows)[number], { type: "group" }>
  expect(g).toMatchObject({ id: "t1", indexes: [1, 2, 3], running: true, failed: 0, last: "Edit t3" })
  expect(g.names).toEqual([
    { name: "Bash", times: 1 },
    { name: "Edit", times: 2 },
  ])
  // opened: each on its own.
  expect(rowsOf(items, { zen: false, open: new Set(["t1"]) }).map((r) => r.type)).toEqual([
    "item",
    "item",
    "item",
    "item",
    "item",
  ])
  // one alone stays an item.
  expect(
    rowsOf([user("u", "x"), tool("t1"), said("a", "y")], { zen: false, open: new Set() }).map((r) => r.type),
  ).toEqual(["item", "item", "item"])
  // zen: only what was said.
  expect(rowsOf(items, { zen: true, open: new Set() })).toEqual([
    { type: "item", index: 0 },
    { type: "item", index: 4 },
  ])
  // what's set aside isn't drawn.
  expect(rowsOf([user("u", "x", { rewound: true }), said("a", "y")], { zen: false, open: new Set() })).toEqual([
    { type: "item", index: 1 },
  ])
})

test("find, history and mentions", () => {
  const items = [
    user("u1", "Fix the LOGIN test"),
    said("a", "the login test is flaky"),
    user("u2", "again"),
    user("u3", "Fix the LOGIN test"),
  ]
  expect(findMatches(items, "login")).toEqual([0, 1, 3])
  expect(findMatches(items, "  ")).toEqual([])
  expect(historyOf(items)).toEqual(["Fix the LOGIN test", "again"])
  expect(historyOf([user("w", "taken back", { withdrawn: true })])).toEqual([])

  expect(mentionAt("look at @src/ma", 15)).toEqual({ sigil: "@", start: 8, query: "src/ma" })
  expect(mentionAt("@", 1)).toEqual({ sigil: "@", start: 0, query: "" })
  expect(mentionAt("fix #12", 7)).toEqual({ sigil: "#", start: 4, query: "12" })
  expect(mentionAt("mail me@example.com", 19)).toBeNull()
  expect(mentionAt("@file done", 10)).toBeNull()
})
