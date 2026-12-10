/**
 * the web app's build: into dist/arco-web, which scripts/build.ts embeds in the arco executable and arco serve
 * serves. `bun run dev:web` serves it with hot reload and passes /ws, /health and /pair to this machine's arco
 * serve (ARCO_DEV_HOST to use another).
 */
import { defineConfig } from "vite"
import react from "@vitejs/plugin-react"
import tailwindcss from "@tailwindcss/vite"

const target = process.env.ARCO_DEV_HOST ?? "http://127.0.0.1:7178"

export default defineConfig({
  plugins: [react(), tailwindcss()],
  build: { outDir: "dist/arco-web", emptyOutDir: true, sourcemap: false, target: "es2022" },
  server: {
    proxy: {
      "/ws": { target, ws: true },
      "/health": target,
      "/pair": target,
    },
  },
})
