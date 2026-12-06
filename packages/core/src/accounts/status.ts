/**
 * Who an account is signed in as: from the agent's own status command, run with that account's
 * profile (never from a guess), such as `claude auth status` or `codex login status`. Anything
 * the agent doesn't say stays null; an agent that doesn't answer gives unknown.
 */
import path from "node:path"
import { readFileSync } from "node:fs"
import { grokHome } from "../agents/grok.ts"
import { gatewayStatus, loadGatewayKey } from "./gateways.ts"
import type { AccountInfo, AccountStatus } from "../types.ts"
import { accountEnv, agentHome, runAndRead } from "./accounts.ts"

/** The claims of a JSON web token, unverified: only to name the account it was issued to. */
function jwtClaims(token: unknown): Record<string, any> | null {
  if (typeof token !== "string") return null
  try {
    return JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"))
  } catch {
    return null
  }
}

const unknownStatus = (source: string): AccountStatus => ({
  signedIn: null,
  method: null,
  email: null,
  plan: null,
  org: null,
  source,
  checkedAt: Date.now(),
})

/**
 * Who an account is signed in as, from the agent's own status command run with the account's
 * profile. Anything the agent doesn't say stays null; an agent that doesn't answer gives unknown.
 */
export async function accountStatus(acc: AccountInfo): Promise<AccountStatus> {
  // A gateway account has no sign-in: its key, asked of the gateway.
  if (acc.gateway) return gatewayStatus(acc, await loadGatewayKey(acc))
  const env = accountEnv(acc)
  if (acc.provider === "claude") {
    const r = await runAndRead(["claude", "auth", "status", "--json"], env, 15_000)
    const text = r?.out ?? ""
    const start = text.indexOf("{")
    const end = text.lastIndexOf("}")
    if (!r || start < 0 || end < start)
      return unknownStatus(
        r ? "claude auth status gave no answer arco understands" : "claude didn't answer (is it installed?)",
      )
    let j: any
    try {
      j = JSON.parse(text.slice(start, end + 1))
    } catch {
      return unknownStatus("claude auth status gave no answer arco understands")
    }
    const method =
      j.authMethod === "claude.ai"
        ? "Claude subscription"
        : j.authMethod === "console"
          ? "Anthropic Console"
          : j.apiKeySource
            ? "API key"
            : typeof j.authMethod === "string"
              ? j.authMethod
              : null
    const str = (v: unknown) => (typeof v === "string" && v ? v : null)
    return {
      signedIn: typeof j.loggedIn === "boolean" ? j.loggedIn : null,
      method: j.loggedIn ? method : null,
      email: j.loggedIn ? str(j.email) : null,
      plan: j.loggedIn ? str(j.subscriptionType) : null,
      org: j.loggedIn ? str(j.orgName) : null,
      source: "claude auth status",
      checkedAt: Date.now(),
    }
  }
  if (acc.provider === "codex") {
    const r = await runAndRead(["codex", "login", "status"], env, 15_000)
    if (!r) return unknownStatus("codex didn't answer (is it installed?)")
    const out = r.out
    const signedIn = /not logged in/i.test(out) ? false : /logged in/i.test(out) ? true : null
    // The key itself is never kept, only how the account signs in.
    const method = !signedIn
      ? null
      : /chatgpt/i.test(out)
        ? "ChatGPT"
        : /api key/i.test(out)
          ? "API key"
          : /access token/i.test(out)
            ? "access token"
            : null
    let email: string | null = null
    let plan: string | null = null
    if (signedIn) {
      // A ChatGPT sign-in names its account and plan in the token Codex keeps (when it keeps it in a file).
      try {
        const auth = JSON.parse(readFileSync(path.join(agentHome(acc)!, "auth.json"), "utf8"))
        const claims = jwtClaims(auth?.tokens?.id_token)
        if (typeof claims?.email === "string") email = claims.email
        const p = claims?.["https://api.openai.com/auth"]?.chatgpt_plan_type
        if (typeof p === "string" && p) plan = p
      } catch {}
    }
    return { signedIn, method, email, plan, org: null, source: "codex login status", checkedAt: Date.now() }
  }
  if (acc.provider === "opencode") {
    // OpenCode keeps its sign-ins per provider in auth.json; without the file arco can't tell.
    try {
      const auth = JSON.parse(readFileSync(path.join(agentHome(acc)!, "auth.json"), "utf8"))
      const names = Object.keys(auth ?? {})
      return {
        signedIn: names.length > 0,
        method: names.length ? names.join(", ") : null,
        email: null,
        plan: null,
        org: null,
        source: "opencode auth.json",
        checkedAt: Date.now(),
      }
    } catch {
      return unknownStatus("opencode keeps its sign-ins where arco doesn't look")
    }
  }
  if (acc.provider === "grok") {
    // grok has no status command; `grok models` says whether you are logged in, and with what.
    const r = await runAndRead(["grok", "models"], env, 20_000)
    if (!r) return unknownStatus("grok didn't answer (is it installed?)")
    const how = /logged in with (\S+?)\.?\s*$/im.exec(r.out)
    const signedIn = /not authenticated|not logged in/i.test(r.out) ? false : how ? true : null
    let email: string | null = null
    if (signedIn) {
      // Its sign-in, keyed by issuer and client, names the account.
      try {
        const auth = JSON.parse(readFileSync(path.join(grokHome(), "auth.json"), "utf8"))
        const first = Object.values(auth ?? {}).find((v: any) => typeof v?.email === "string") as
          | { email: string }
          | undefined
        email = first?.email ?? null
      } catch {}
    }
    return {
      signedIn,
      method: signedIn ? (how?.[1] ?? null) : null,
      email,
      plan: null,
      org: null,
      source: "grok models",
      checkedAt: Date.now(),
    }
  }
  return unknownStatus(`${acc.provider} signs in on its own; arco runs it with your normal login`)
}
