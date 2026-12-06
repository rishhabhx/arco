import path from "node:path"

/**
 * this process's environment with `dir` first on PATH, under one name. Windows spells the variable
 * as it likes (Path, PATH, or both, as under `bun run`), and a child given two spellings may read
 * the one without `dir`.
 */
export function envWithBin(dir: string): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && k.toUpperCase() !== "PATH") env[k] = v
  env.PATH = `${dir}${path.delimiter}${process.env.PATH ?? ""}`
  return env
}
