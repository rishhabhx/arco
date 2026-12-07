/**
 * the dashboard entry. Solid's JSX transform is a Bun plugin, registered here before any .tsx
 * module loads, so the CLI can run from anywhere without a bunfig preload. the executable's .tsx
 * was transformed when it was built, so it leaves the transform (and its compiler) out.
 */
export async function runTui(opts: {
  cwd: string
  agent?: { project: string | null }
}): Promise<{ restart?: boolean }> {
  if (process.env.ARCO_BUILD !== "compiled") await import("@opentui/solid/preload")
  const { startApp } = await import("./app.tsx")
  return startApp(opts)
}
