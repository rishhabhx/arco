/**
 * reaching arco serve through Tailscale: `tailscale serve` gives the listener an HTTPS address on the tailnet
 * (https://<machine>.<tailnet>.ts.net) with a real certificate, reachable from the user's other devices on any
 * network. arco only asks Tailscale's own CLI; signing in stays arco's (devices sign with their keys).
 */
import { capture } from "../platform/capture.ts"
import { resolveArgv } from "../agents/adapters.ts"
import { ArcoError } from "../protocol.ts"

export interface TailscaleState {
  installed: boolean
  /** connected to its tailnet (null: its CLI didn't say). */
  running: boolean | null
  /** this machine's MagicDNS name, without the final dot. */
  dnsName: string | null
  /** the tailnet gives HTTPS certificates, which serve --https needs (null: an older CLI doesn't say). */
  https: boolean | null
}

const TIMEOUT = 15_000

async function run(args: string[]) {
  let argv: string[]
  try {
    argv = resolveArgv(["tailscale", ...args])
  } catch {
    return null
  }
  return capture(argv, { timeoutMs: TIMEOUT })
}

export async function tailscaleState(): Promise<TailscaleState> {
  const r = await run(["status", "--json"])
  if (!r) return { installed: false, running: null, dnsName: null, https: null }
  let s: Record<string, any> = {}
  try {
    s = JSON.parse(r.out)
  } catch {}
  const name = typeof s.Self?.DNSName === "string" ? s.Self.DNSName.trim().replace(/\.$/, "") : ""
  const caps = s.Self?.CapMap
  return {
    installed: true,
    running: typeof s.BackendState === "string" ? s.BackendState === "Running" : null,
    dnsName: name || null,
    https:
      caps && typeof caps === "object"
        ? "https" in caps
        : Array.isArray(s.CertDomains)
          ? s.CertDomains.length > 0
          : null,
  }
}

/** serve the listener at https://<machine name> on the tailnet; the address devices reach it by. */
export async function tailscaleServe(localPort: number): Promise<string> {
  const st = await tailscaleState()
  if (!st.installed)
    throw new ArcoError("tailscale_missing", "Tailscale isn't installed here. Get it from tailscale.com/download.")
  if (st.running === false || !st.dnsName)
    throw new ArcoError("tailscale_down", "Tailscale isn't connected. Sign in to it first.", "tailscale up")
  // without HTTPS certificates serve prints how to turn them on and configures nothing.
  if (st.https === false)
    throw new ArcoError(
      "tailscale_https_off",
      "Your tailnet doesn't give HTTPS certificates yet: turn on MagicDNS and HTTPS in Tailscale's admin console (DNS page).",
    )
  const r = await run(["serve", "--bg", "--https=443", `http://127.0.0.1:${localPort}`])
  if (r?.code !== 0 || r.timedOut)
    throw new ArcoError(
      "tailscale_serve_failed",
      `tailscale serve failed: ${(r?.err || r?.out || "no answer").trim().split("\n")[0]}`,
    )
  return `https://${st.dnsName}`
}

/** stop serving it on the tailnet (only arco's address: https on 443). */
export async function tailscaleUnserve(): Promise<void> {
  await run(["serve", "--https=443", "off"])
}
