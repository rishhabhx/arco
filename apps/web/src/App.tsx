import { useCallback, useEffect, useState } from "react"
import { useRoute } from "./router.ts"
import { ready } from "./state.ts"
import { Home } from "./screens/Home.tsx"
import { AddHost, PairFromLink } from "./screens/Pair.tsx"
import { Session } from "./screens/Session.tsx"

/** a pairing link this page was opened with (#pair=…&host=…), taken once. */
const pairLink = location.hash.includes("pair=") ? location.href : null

export function App() {
  const [loaded, setLoaded] = useState(false)
  const [pairing, setPairing] = useState(pairLink)
  const route = useRoute()
  useEffect(() => {
    ready.then(
      () => setLoaded(true),
      () => setLoaded(true),
    )
  }, [])
  const done = useCallback(() => setPairing(null), [])
  if (!loaded) return null
  if (pairing) return <PairFromLink link={pairing} done={done} />
  if (route.name === "add") return <AddHost />
  if (route.name === "session") return <Session hostId={route.hostId} sessionId={route.sessionId} />
  return <Home />
}
