/** pairing with a host: from the link the app was opened with (arco pair), or one pasted in (Add host). */
import { useEffect, useState } from "react"
import { parsePairingLink } from "@arco/client"
import { navigate } from "../router.ts"
import { catalog } from "../state.ts"
import { Button, Header } from "../ui.tsx"

export function PairFromLink({ link, done }: { link: string; done: () => void }) {
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    // the secret is in the fragment: out of the address bar and history before anything else.
    history.replaceState(null, "", location.pathname)
    catalog.pair(link).then(
      () => {
        done()
        navigate("/", true)
      },
      (e: Error) => setError(e.message),
    )
  }, [link, done])
  return (
    <div className="m-auto max-w-sm px-6 py-24 text-center">
      {error ? (
        <>
          <p className="mb-2 text-red-300">Couldn't pair.</p>
          <p className="mb-6 text-sm text-zinc-400">{error}</p>
          <Button
            onClick={() => {
              done()
              navigate("/", true)
            }}
          >
            OK
          </Button>
        </>
      ) : (
        <p className="text-zinc-300">Pairing with this host…</p>
      )}
    </div>
  )
}

export function AddHost() {
  const [link, setLink] = useState("")
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const submit = async () => {
    setError(null)
    if (!parsePairingLink(link.trim())) return setError("That isn't a pairing link. On the host, arco pair prints one.")
    setBusy(true)
    try {
      await catalog.pair(link.trim())
      navigate("/", true)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="flex min-h-full flex-col">
      <Header back={() => history.back()}>
        <span className="font-medium">Add a host</span>
      </Header>
      <form
        className="flex flex-col gap-3 p-4"
        onSubmit={(e) => {
          e.preventDefault()
          void submit()
        }}
      >
        <p className="text-sm text-zinc-400">
          On the machine to add, run <code className="text-emerald-300">arco pair</code> and paste its link. The link
          works once, for 5 minutes.
        </p>
        <textarea
          value={link}
          onChange={(e) => setLink(e.target.value)}
          rows={3}
          placeholder="https://…/#pair=…"
          className="rounded-lg border border-zinc-800 bg-zinc-950 p-3 font-mono text-sm outline-none focus:border-emerald-600"
        />
        {error && <p className="text-sm text-red-300">{error}</p>}
        <div>
          <Button type="submit" tone="primary" disabled={busy || !link.trim()}>
            {busy ? "Pairing…" : "Pair"}
          </Button>
        </div>
      </form>
    </div>
  )
}
