/**
 * a host's state as a client holds it: its sessions (a snapshot from subscribe, then updates) and, for a chat
 * session, its items. each is asked again whenever the connection is new, and stays readable while it's not live
 * (the client says it isn't live; the data is never passed off as current).
 */
import type { ProjectInfo, SessionInfo } from "@arco/core/types"
import type { ChatItem, ChatTarget } from "@arco/core/chat/types"
import { Observable } from "./observable.ts"
import type { Connection } from "./connection.ts"

export interface SessionsState {
  sessions: SessionInfo[]
  /** a snapshot has come since the last connection; false: what's here may be stale. */
  synced: boolean
}

const byNewest = (a: SessionInfo, b: SessionInfo) => b.createdAt - a.createdAt

export function sessionsStore(conn: Connection) {
  const state = new Observable<SessionsState>({ sessions: [], synced: false })
  const offs = [
    conn.onLive(() => {
      state.update((s) => ({ ...s, synced: false }))
      conn
        .request("subscribe")
        .then((r) => state.set({ sessions: [...r.sessions].sort(byNewest), synced: true }))
        .catch(() => {})
    }),
    conn.on("session.updated", (s: SessionInfo) =>
      state.update((st) => {
        const i = st.sessions.findIndex((x) => x.id === s.id)
        const sessions = i < 0 ? [s, ...st.sessions] : st.sessions.map((x, j) => (j === i ? s : x))
        return { ...st, sessions: sessions.sort(byNewest) }
      }),
    ),
    conn.on("session.removed", (e: { id: string }) =>
      state.update((st) => ({ ...st, sessions: st.sessions.filter((x) => x.id !== e.id) })),
    ),
    conn.state.subscribe((c) => {
      if (c.phase !== "live") state.update((s) => (s.synced ? { ...s, synced: false } : s))
    }),
  ]
  return {
    state,
    close: () => {
      for (const off of offs) off()
    },
  }
}

export interface ChatView {
  items: ChatItem[]
  target: ChatTarget | null
  running: boolean
  synced: boolean
}

/** a chat session's items: all of them on each new connection, then each added, replaced or written on. */
export function chatStore(conn: Connection, sessionId: string) {
  const state = new Observable<ChatView>({ items: [], target: null, running: false, synced: false })
  const load = () =>
    conn
      .request("chat.items", { id: sessionId })
      .then((r) => state.set({ items: r.items, target: r.target, running: r.running, synced: true }))
      .catch(() => {})
  const offs = [
    conn.onLive(load),
    conn.on("chat.item", (e: { id: string; item: ChatItem }) => {
      if (e.id !== sessionId) return
      state.update((s) => {
        const i = s.items.findIndex((x) => x.id === e.item.id)
        return { ...s, items: i < 0 ? [...s.items, e.item] : s.items.map((x, j) => (j === i ? e.item : x)) }
      })
    }),
    conn.on("chat.delta", (e: { id: string; delta: { item: string; text: string } }) => {
      if (e.id !== sessionId) return
      state.update((s) => ({
        ...s,
        items: s.items.map((x) =>
          x.id === e.delta.item && (x.kind === "assistant" || x.kind === "thinking")
            ? { ...x, text: x.text + e.delta.text }
            : x,
        ),
      }))
    }),
    conn.on("session.updated", (s: SessionInfo) => {
      if (s.id === sessionId) state.update((v) => ({ ...v, running: s.status === "working" }))
    }),
  ]
  return {
    state,
    reload: load,
    close: () => {
      for (const off of offs) off()
    },
  }
}

export interface ProjectsState {
  projects: ProjectInfo[]
  synced: boolean
}

/** a host's projects: asked on each new connection, and again with reload() after a change. */
export function projectsStore(conn: Connection) {
  const state = new Observable<ProjectsState>({ projects: [], synced: false })
  const load = () =>
    conn
      .request("project.list")
      .then((projects) => state.set({ projects, synced: true }))
      .catch(() => {})
  const offs = [conn.onLive(load)]
  return {
    state,
    reload: load,
    close: () => {
      for (const off of offs) off()
    },
  }
}
