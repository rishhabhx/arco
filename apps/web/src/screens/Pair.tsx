/** pairing with a host: from the link the app was opened with (arco pair), or one pasted in (Add host). */
import { parsePairingLink } from "@arco/client"
import { Link2, PanelLeft } from "lucide-react"
import { useEffect, useState } from "react"
import { Logo } from "../components/sidebar/Sidebar.tsx"
import { navigate } from "../router.ts"
import { catalog } from "../state.ts"
import { Button } from "../ui/button.tsx"
import { Spinner } from "../ui/misc.tsx"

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
    <div className="flex h-full flex-col items-center justify-center px-6 text-center">
      <Logo className="mb-6 size-10" />
      {error ? (
        <>
          <p className="mb-1 font-medium">Couldn't pair</p>
          <p className="mb-6 max-w-sm text-sm text-muted-foreground">{error}</p>
          <Button
            onClick={() => {
              done()
              navigate("/", true)
            }}
          >
            Continue
          </Button>
        </>
      ) : (
        <p className="flex items-center gap-2 text-muted-foreground">
          <Spinner /> Pairing with this host…
        </p>
      )}
    </div>
  )
}

export function AddHost({ onMenu, first }: { onMenu?: () => void; first?: boolean }) {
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
    <div className="flex h-full min-w-0 flex-1 flex-col">
      {onMenu && (
        <div className="safe-top flex h-12 items-center px-3 md:hidden">
          <Button variant="ghost" size="icon-sm" onClick={onMenu}>
            <PanelLeft />
          </Button>
        </div>
      )}
      <div className="m-auto w-full max-w-md px-6 pb-[10vh]">
        <Logo className="mb-6 size-10" />
        <h1 className="text-2xl font-semibold tracking-tight">{first ? "Welcome to arco" : "Add a host"}</h1>
        <p className="mt-2 text-sm text-muted-foreground">
          On the machine your agents run on, run{" "}
          <code className="rounded bg-code px-1 py-0.5 font-mono text-[0.85em] text-foreground">arco pair</code> and
          open its link here, or paste it below. A link works once, for five minutes.
        </p>
        <form
          className="mt-6 flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault()
            void submit()
          }}
        >
          <div className="flex items-center gap-2 rounded-[var(--radius-control)] border border-input bg-card px-3 focus-within:border-ring">
            <Link2 className="size-4 text-muted-foreground" />
            <input
              value={link}
              onChange={(e) => setLink(e.target.value)}
              placeholder="https://…/#pair=…"
              className="h-10 flex-1 bg-transparent font-mono text-sm outline-none"
            />
          </div>
          {error && <p className="text-sm text-destructive">{error}</p>}
          <Button type="submit" variant="primary" size="md" disabled={busy || !link.trim()}>
            {busy ? "Pairing…" : "Pair"}
          </Button>
        </form>
      </div>
    </div>
  )
}
