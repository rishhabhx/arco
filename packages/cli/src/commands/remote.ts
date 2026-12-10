/** remote access: this machine as a host (serve, pair, devices) and as a device of other hosts (hosts). */
import { ArcoError } from "@arco/core/protocol"
import type { Command, CommandModule, OfflineCtx } from "./shared.ts"
import { boxTable, flagText, out } from "./shared.ts"
import { qrLines } from "../qr.ts"

const ago = (t: number | null) => {
  if (!t) return "never"
  const s = Math.round((Date.now() - t) / 1000)
  if (s < 60) return "just now"
  if (s < 3600) return `${Math.round(s / 60)}m ago`
  if (s < 86400) return `${Math.round(s / 3600)}h ago`
  return `${Math.round(s / 86400)}d ago`
}

/**
 * arco serve [on [--tailscale | --url <address>] | off]: whether paired devices can reach this machine, and the
 * address they reach it by from elsewhere.
 */
const serveCommand: Command = async ({ c, rest, flags, json }) => {
  const want = rest[0]
  if (want !== undefined && want !== "on" && want !== "off" && want !== "status")
    throw new ArcoError("invalid_arguments", "arco serve takes on, off or status.", "arco serve on")
  const url = flagText(flags, "url")
  const tailscale = flags.tailscale === true ? true : flags.tailscale === false ? false : undefined
  if (url !== undefined && tailscale) throw new ArcoError("invalid_arguments", "Give --tailscale or --url, not both.")
  // --relay <address> names one, --no-relay leaves it.
  const relay = flags.relay === false ? null : flagText(flags, "relay")
  const st =
    want === "on" || want === "off" || url !== undefined || tailscale !== undefined || relay !== undefined
      ? await c.request("remote.set", {
          enabled: want === undefined ? undefined : want === "on",
          tailscale,
          publicUrl: url,
          relay,
        })
      : await c.request("remote.status")
  out(json, st, () => {
    if (st.error) return `✗ Not listening: ${st.error}`
    if (!st.listening)
      return "Off: no device can reach this machine. Turn it on with arco serve on, or pair one: arco pair"
    return [
      `Listening on ${st.urls.join(", ")} (host ${st.hostId}).`,
      `${st.connected.length} device${st.connected.length === 1 ? "" : "s"} connected.`,
      st.publicUrl
        ? `Devices elsewhere reach it at ${st.publicUrl}${st.tailscale ? " (tailscale serve, on your tailnet)" : ""}.`
        : "It listens on this machine only: arco serve on --tailscale gives it an HTTPS address on your tailnet, or --url names a tunnel of your own.",
      st.relay
        ? st.relay.connected
          ? `Reachable from anywhere through the relay ${st.relay.url} (end to end encrypted).`
          : st.relay.error
            ? `✗ Not connected to the relay ${st.relay.url}: ${st.relay.error}`
            : `Connecting to the relay ${st.relay.url}…`
        : "",
      "Devices sign in with their own keys, whichever way they come. Pair one: arco pair",
    ]
      .filter(Boolean)
      .join("\n")
  })
  return st.error ? 1 : 0
}

const LOCAL = /^https?:\/\/(127\.|localhost|\[::1\])/

/** arco pair [--scope read|operate|full] [--label phone] [--minutes 5]: a one-time link a device pairs with. */
const pairCommand: Command = async ({ c, flags, json }) => {
  const minutes = flagText(flags, "minutes")
  const p = await c.request("devices.pair", {
    scope: flagText(flags, "scope"),
    label: flagText(flags, "label"),
    ttlMinutes: minutes === undefined ? undefined : Number(minutes),
  })
  out(json, p, () =>
    [
      `Pair a device with this link (once, within ${Math.round((p.expiresAt - Date.now()) / 60_000)} minutes; it can ${p.scopes.join(", ")}):`,
      "",
      ...p.urls.map((u) => `    ${u}`),
      "",
      // a phone scans the address other devices reach, when there is one.
      ...(process.stdout.isTTY
        ? [...qrLines(p.urls.find((u) => !LOCAL.test(u)) ?? p.urls[0] ?? "").map((l) => `    ${l}`), ""]
        : []),
      "On another machine running arco:  arco hosts add '<link>'",
      "Through a tunnel or tailscale serve, give the address it reaches this one by: arco hosts add '<link>' --url https://…",
      p.scopes.includes("terminal")
        ? "! This device will be able to type into terminals: that is a shell on this machine as you."
        : "",
    ]
      .filter((l, i, a) => l !== "" || a[i - 1] !== "")
      .join("\n"),
  )
  return 0
}

/** arco devices [rm <id> | rename <id> <name>]: the devices paired with this machine. */
const devicesCommand: Command = async ({ c, rest, json }) => {
  const [sub, id, ...name] = rest
  if (sub === "rm" || sub === "revoke") {
    if (!id) throw new ArcoError("missing_argument", "Which device? Its id is in arco devices.", "arco devices")
    const r = await c.request("devices.revoke", { id })
    out(json, r, () => (r.revoked ? `Revoked ${id}: it can't connect again.` : `${id} was already revoked.`))
    return 0
  }
  if (sub === "rename") {
    if (!id || !name.length) throw new ArcoError("missing_argument", "arco devices rename <id> <name>", "arco devices")
    const r = await c.request("devices.rename", { id, label: name.join(" ") })
    out(json, r, () => `${id} is now ${r?.label}.`)
    return 0
  }
  if (sub !== undefined && sub !== "ls" && sub !== "list")
    throw new ArcoError("invalid_arguments", `Unknown devices command ${sub}.`, "arco devices")
  const list = await c.request("devices.list")
  out(json, list, () =>
    list.length
      ? boxTable(
          list.map((x) => [
            x.id,
            x.label,
            x.scopes.join(","),
            x.revokedAt ? "revoked" : x.connected ? "connected" : `seen ${ago(x.lastSeenAt)}`,
          ]),
          ["ID", "NAME", "CAN", "NOW"],
        )
      : "No devices paired yet. Pair one: arco pair",
  )
  return 0
}

/** arco hosts [add <link> [--name n] [--url u] | rm <name>]: the hosts this machine is paired with. */
async function hostsCommand({ rest, flags, json }: OfflineCtx): Promise<number> {
  const { addHost, loadHosts, removeHost } = await import("@arco/core/remote/identity")
  const [sub, arg] = rest
  if (sub === "add") {
    if (!arg) throw new ArcoError("missing_argument", "Give the link arco pair printed on the host.", "arco hosts")
    const h = await addHost(arg, { name: flagText(flags, "name"), url: flagText(flags, "url") })
    out(
      json,
      h,
      () =>
        `Paired with ${h.label} as ${h.name} (it lets this machine ${h.scopes.join(", ")}).\n\n    arco --host ${h.name}`,
    )
    return 0
  }
  if (sub === "rm" || sub === "remove") {
    if (!arg) throw new ArcoError("missing_argument", "Which host?", "arco hosts")
    const h = removeHost(arg)
    out(json, h, () => `Forgot ${h.name}. To revoke this machine there too: arco --host <it> devices rm ${h.deviceId}`)
    return 0
  }
  if (sub !== undefined && sub !== "ls" && sub !== "list")
    throw new ArcoError("invalid_arguments", `Unknown hosts command ${sub}.`, "arco hosts")
  const hosts = loadHosts()
  out(json, hosts, () =>
    hosts.length
      ? boxTable(
          hosts.map((h) => [
            h.name,
            h.label,
            h.relay && h.relay !== h.url ? `${h.url} (or its relay)` : h.relay ? `${h.url} (relay)` : h.url,
            h.scopes.join(","),
          ]),
          ["NAME", "MACHINE", "ADDRESS", "CAN"],
        )
      : "No hosts yet. On the other machine run arco pair, then here: arco hosts add '<link>'",
  )
  return 0
}

export const commands: CommandModule["commands"] = { serve: serveCommand, pair: pairCommand, devices: devicesCommand }
export const offline: CommandModule["offline"] = { hosts: hostsCommand }
