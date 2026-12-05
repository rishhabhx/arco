#!/usr/bin/env node
// The `arco` command npm installs: runs the arco executable for this machine, from the platform
// package npm installed beside this one as an optional dependency.
"use strict"
const { spawn } = require("node:child_process")
const fs = require("node:fs")

const PACKAGE = "arcocode"
const SCOPE = "@arcocode"

function isMusl() {
  if (process.platform !== "linux") return false
  try {
    const report = process.report && process.report.getReport()
    if (report && report.header) return !report.header.glibcVersionRuntime
  } catch {}
  return fs.existsSync("/etc/alpine-release")
}

function findExecutable() {
  if (process.env.ARCO_BINARY) return process.env.ARCO_BINARY
  const name = `${SCOPE}/${process.platform}-${process.arch}${isMusl() ? "-musl" : ""}`
  try {
    return require.resolve(`${name}/bin/${process.platform === "win32" ? "arco.exe" : "arco"}`)
  } catch {
    return null
  }
}

const exe = findExecutable()
if (!exe) {
  console.error(`arco: there is no arco executable for ${process.platform}-${process.arch}${isMusl() ? " (musl)" : ""} in this install.`)
  console.error(`It comes in an optional dependency of ${PACKAGE}: reinstall without --omit=optional or --no-optional.`)
  process.exit(1)
}

const child = spawn(exe, process.argv.slice(2), { stdio: "inherit" })
// Ctrl+C reaches the executable from the terminal itself; waiting for it keeps its last output
// before the prompt. Signals sent to this process alone are passed on.
process.on("SIGINT", () => {})
for (const sig of ["SIGTERM", "SIGHUP"]) {
  process.on(sig, () => {
    try {
      child.kill(sig)
    } catch {}
  })
}
child.on("error", (e) => {
  console.error(`arco: could not run ${exe}: ${e.message}`)
  process.exit(1)
})
child.on("exit", (code, signal) => {
  if (signal && process.platform !== "win32") {
    process.removeAllListeners(signal)
    process.kill(process.pid, signal)
  } else process.exit(code === null ? 1 : code)
})
