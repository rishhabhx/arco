/** Tiny argument parser: positionals plus --flag, --flag=value, --flag value, and -x short flags. */
export interface Parsed {
  positionals: string[]
  flags: Record<string, string | boolean>
}

export function parseArgs(argv: string[], valueFlags: string[] = []): Parsed {
  const positionals: string[] = []
  const flags: Record<string, string | boolean> = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (a === "--") {
      positionals.push(...argv.slice(i + 1))
      break
    }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=")
      if (eq > 0) flags[a.slice(2, eq)] = a.slice(eq + 1)
      else {
        const name = a.slice(2)
        if (name.startsWith("no-")) flags[name.slice(3)] = false
        else if (valueFlags.includes(name) && i + 1 < argv.length) flags[name] = argv[++i]!
        else flags[name] = true
      }
    } else if (a.startsWith("-") && a.length > 1 && !/^-\d/.test(a)) {
      const name = a.slice(1)
      if (valueFlags.includes(name) && i + 1 < argv.length) flags[name] = argv[++i]!
      else flags[name] = true
    } else positionals.push(a)
  }
  return { positionals, flags }
}
