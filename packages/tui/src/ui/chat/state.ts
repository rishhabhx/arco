/**
 * a chat as a screen follows it: its items, read once and then kept up with the daemon's chat.item and chat.delta
 * events, and the sessions it started, kept up with session.updated, to show how each is doing. a reply's pieces are
 * put in together at most every frame or so, not one by one as they come, so a fast stream draws smoothly.
 */
import { batch, createEffect, createSignal, on, onCleanup } from "solid-js"
import { createStore, produce, reconcile } from "solid-js/store"
import type { ArcoClient, SessionInfo } from "@arco/core"
import type { ChatItem } from "@arco/core/chat/types"

/** how long a reply's pieces are held before they're drawn: about two frames. */
const FRAME_MS = 32

export function createChat(client: ArcoClient, id: () => string | null) {
  const [chat, setChat] = createStore<{ items: ChatItem[] }>({ items: [] })
  const [loaded, setLoaded] = createSignal(false)
  /** the sessions it started, as they are now. */
  const [started, setStarted] = createStore<Record<string, SessionInfo>>({})
  const at = new Map<string, number>()

  const index = (items: ChatItem[]) => {
    at.clear()
    items.forEach((it, i) => {
      at.set(it.id, i)
    })
  }
  const upsert = (item: ChatItem) => {
    // the item as it ended up replaces its pieces: any still held are part of it.
    held.delete(item.id)
    const i = at.get(item.id)
    if (i === undefined) {
      at.set(item.id, chat.items.length)
      setChat("items", chat.items.length, item)
    } else setChat("items", i, reconcile(item))
    if (item.kind === "notice" && item.session) void follow(item.session)
  }
  const follow = async (sid: string) => {
    if (started[sid]) return
    const s = (await client.request("session.get", { id: sid }).catch(() => null)) as SessionInfo | null
    if (s) setStarted(sid, s)
  }

  /** pieces of replies not drawn yet, by item; put in together on the next flush. */
  const held = new Map<string, string>()
  let flushSoon: ReturnType<typeof setTimeout> | null = null
  const flush = () => {
    flushSoon = null
    if (!held.size) return
    const take = [...held]
    held.clear()
    batch(() => {
      for (const [item, text] of take) {
        const i = at.get(item)
        if (i === undefined) continue
        setChat(
          "items",
          i,
          produce((it: ChatItem) => {
            if (it.kind === "assistant" || it.kind === "thinking") it.text += text
          }),
        )
      }
    })
  }

  let seq = 0
  const load = async (sid: string) => {
    const mine = ++seq
    const r = await client.request("chat.items", { id: sid }).catch(() => null)
    if (mine !== seq || !r) return
    batch(() => {
      index(r.items)
      setChat("items", reconcile(r.items))
      setLoaded(true)
    })
    for (const it of r.items) if (it.kind === "notice" && it.session) void follow(it.session)
  }
  createEffect(
    on(id, (sid) => {
      seq++
      at.clear()
      held.clear()
      setChat("items", [])
      setLoaded(false)
      if (sid)
        void client.request("subscribe").then(
          () => load(sid),
          () => load(sid),
        )
    }),
  )

  const offs = [
    client.on("chat.item", (e: { id: string; item: ChatItem }) => {
      if (e.id === id()) upsert(e.item)
    }),
    client.on("chat.delta", (e: { id: string; delta: { item: string; text: string } }) => {
      if (e.id !== id()) return
      held.set(e.delta.item, (held.get(e.delta.item) ?? "") + e.delta.text)
      flushSoon ??= setTimeout(flush, FRAME_MS)
    }),
    client.on("session.updated", (s: SessionInfo) => {
      if (started[s.id]) setStarted(s.id, reconcile(s))
    }),
  ]
  onCleanup(() => {
    for (const off of offs) off()
    if (flushSoon) clearTimeout(flushSoon)
  })

  const pending = () => {
    for (let i = chat.items.length - 1; i >= 0; i--) {
      const it = chat.items[i]!
      if (it.kind === "approval" && it.status === "pending") return it
    }
    return null
  }
  /** the sessions it started, newest last. */
  const sessions = () =>
    chat.items
      .filter((i): i is Extract<ChatItem, { kind: "notice" }> => i.kind === "notice" && Boolean(i.session))
      .map((i) => i.session!)

  return {
    items: () => chat.items,
    loaded,
    started: (sid: string) => started[sid] as SessionInfo | undefined,
    sessions,
    pending,
    send: (text: string, steer = false) => client.request("chat.send", { id: id()!, text, steer }),
    /** a queued message taken back: its text, to write again. */
    withdraw: (item: string) => client.request("chat.withdraw", { id: id()!, item }).then((r) => r.text),
    sendNow: (item: string) => client.request("chat.sendNow", { id: id()!, item }),
    rewind: (item: string, text: string) => client.request("chat.rewind", { id: id()!, item, text }),
    fork: (item: string) => client.request("chat.fork", { id: id()!, item }),
    mentions: (sigil: "@" | "#", query: string) => client.request("chat.mentions", { id: id()!, sigil, query }),
    /** the messages waiting for the turn under way to end, oldest first. */
    queued: () =>
      chat.items.filter(
        (i): i is Extract<ChatItem, { kind: "user" }> => i.kind === "user" && Boolean(i.queued) && !i.withdrawn,
      ),
    answer: (item: string, allow: boolean, always = false) =>
      client.request("chat.answer", { id: id()!, item, allow, always }),
    interrupt: () => client.request("chat.interrupt", { id: id()! }),
  }
}

export type Chat = ReturnType<typeof createChat>
