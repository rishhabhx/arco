/**
 * The dashboard entry. Solid's JSX transform is a Bun plugin, registered here before any .tsx
 * module loads, so the CLI can run from anywhere without a bunfig preload.
 */
export async function runTui(opts: { cwd: string }): Promise<void> {
  await import("@opentui/solid/preload")
  const { startApp } = await import("./app.tsx")
  return startApp(opts)
}
