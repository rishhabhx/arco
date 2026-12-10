/**
 * what a client keeps between runs: this device's key and the hosts it's paired with. each platform gives its own
 * (a browser: IndexedDB, with the key non-extractable; React Native: the keychain); tests use memoryStorage.
 */
import type { PublicJwk } from "@arco/core/remote/keys"
import type { Scope } from "@arco/core/remote/scopes"

export interface DeviceKey {
  privateKey: CryptoKey
  publicJwk: PublicJwk
}

export interface HostRecord {
  hostId: string
  /** what the host calls itself (its machine's name). */
  label: string
  /** where its listener is: http(s)://host[:port], the address this device paired over. */
  url: string
  deviceId: string
  scopes: Scope[]
  addedAt: number
  /** the host's identity key, learned pairing or signing in directly; what a relay route is checked against. */
  hostKey?: PublicJwk | null
  /** a relay the host is reached through from anywhere (https://…), as the host told it; null when none. */
  relay?: string | null
}

export interface ClientStorage {
  loadKey(): Promise<DeviceKey | null>
  saveKey(key: DeviceKey): Promise<void>
  loadHosts(): Promise<HostRecord[]>
  saveHosts(hosts: HostRecord[]): Promise<void>
}

export function memoryStorage(): ClientStorage {
  let key: DeviceKey | null = null
  let hosts: HostRecord[] = []
  return {
    loadKey: async () => key,
    saveKey: async (k) => void (key = k),
    loadHosts: async () => hosts.map((h) => ({ ...h })),
    saveHosts: async (h) => void (hosts = h.map((x) => ({ ...x }))),
  }
}
