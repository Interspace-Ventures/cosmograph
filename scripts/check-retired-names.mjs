#!/usr/bin/env node
// Retired-names guard (mirrors Exo's `check:names` entry for retired secrets-provider names).
// History: 2026-11-13 the secrets provider moved to Bitwarden and 1Password was retired here.
// 2026-12-25 (BC35, Bitwarden sunset): 1Password is the secrets home again (Samir, 2026-12-07: new
// logins are created in 1Password; Exo un-retired the name by Overwatch ruling 2026-12-10), so the
// provider, its SDK and OP_SERVICE_ACCOUNT_TOKEN are live names. What stays retired is the
// `op://` secret-reference scheme: Cosmograph reads 1Password items by title through the SDK
// (scripts/convex/onepassword.mjs, artifacts/api-server/src/lib/onePassword.ts) and never resolves
// op:// references, so one appearing in config would silently not resolve.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const RETIRED = new RegExp(
  ['\\bop' + ':\\/\\/'].join('|'),
  'i',
)
const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', '.next', '.expo', 'coverage', '.turbo', '.cache'])
const MAX_BYTES = 5 * 1024 * 1024
// Paths (relative to the repo root) allowed to mention a retired name, each with a reason.
const ALLOW = new Map([
  ['scripts/check-retired-names.mjs', 'this guard: it names what it forbids'],
])

const hits = []
const walk = (dir) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(path)
      continue
    }
    if (!entry.isFile()) continue
    const rel = relative(root, path)
    if (ALLOW.has(rel)) continue
    if (RETIRED.test(entry.name)) {
      hits.push(`${rel} (file name)`)
      continue
    }
    if (statSync(path).size > MAX_BYTES) continue
    const buf = readFileSync(path)
    if (buf.subarray(0, 8000).includes(0)) continue // binary
    const lines = buf.toString('utf8').split('\n')
    lines.forEach((line, i) => {
      if (RETIRED.test(line)) hits.push(`${rel}:${i + 1}`)
    })
  }
}
walk(root)

if (hits.length) {
  console.error(
    `check-retired-names: ${hits.length} mention(s) of a retired secrets name (op:// references are not resolved; read 1Password items by title):`,
  )
  for (const hit of hits) console.error(`  ${hit}`)
  process.exit(1)
}
console.log('check-retired-names: ok')
