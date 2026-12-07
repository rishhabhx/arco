/**
 * a chat as a screen follows it: its items, read once and then kept up with the daemon's chat.item and chat.delta
 * events, and the sessions it started, kept up with session.updated, to show how each is doing.
 */
import { batch, createEffect, createSignal, on, onCleanup } from "solid-js"
import { createStore, produce, reconcile } from "solid-js/store"
import type { ArcoClient, SessionInfo } from "@arco/core"
import type { ChatItem } from "@arco/core/chat/types"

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
      const i = at.get(e.delta.item)
      if (i === undefined) return
      setChat(
        "items",
        i,
        produce((it: ChatItem) => {
          if (it.kind === "assistant" || it.kind === "thinking") it.text += e.delta.text
        }),
      )
    }),
    client.on("session.updated", (s: SessionInfo) => {
      if (started[s.id]) setStarted(s.id, reconcile(s))
    }),
  ]
  onCleanup(() => {
    for (const off of offs) off()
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
    send: (text: string) => client.request("chat.send", { id: id()!, text }),
    answer: (item: string, allow: boolean, always = false) =>
      client.request("chat.answer", { id: id()!, item, allow, always }),
    interrupt: () => client.request("chat.interrupt", { id: id()! }),
  }
}

export type Chat = ReturnType<typeof createChat>
