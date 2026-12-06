#!/usr/bin/env bun
/**
 * arco's entry. Agent hooks run on every prompt and turn of every agent, so `arco hook …` loads
 * only what it needs (hook.ts); every other command loads the CLI (cli.ts).
 */
const argv = process.argv.slice(2)
if (argv[0] === "hook") {
  const { runHook } = await import("./hook.ts")
  // Exit at once: a report given up on leaves its timer behind.
  process.exit(await runHook(argv).catch(() => 0))
}
await import("./cli.ts")

export {}
