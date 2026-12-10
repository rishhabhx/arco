import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import { App } from "./App.tsx"
import "./index.css"
import { listenForOpens } from "./lib/push.ts"
import { navigate } from "./router.ts"

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)

if ("serviceWorker" in navigator && window.isSecureContext) void navigator.serviceWorker.register("/sw.js")
listenForOpens((path) => navigate(path))
