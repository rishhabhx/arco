/** arco's client runtime, for any app that isn't the terminal: browsers, React Native, tests. no UI framework. */
export { Catalog, type CatalogSession, type HostView } from "./catalog.ts"
export { Connection, RequestError, type Attachment, type ConnectionState, type Phase } from "./connection.ts"
export { Observable } from "./observable.ts"
export { ensureKey, health, pair, PairingError, parsePairingLink } from "./pairing.ts"
export { memoryStorage, type ClientStorage, type DeviceKey, type HostRecord } from "./storage.ts"
export {
  chatStore,
  type ChatView,
  type ProjectsState,
  projectsStore,
  sessionsStore,
  type SessionsState,
} from "./stores.ts"
