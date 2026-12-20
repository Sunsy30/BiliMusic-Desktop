#!/usr/bin/env node
import {checkDomAssertions} from './check-dom-assertions.mjs'
// New tests must be TypeScript. Existing JavaScript tests are grandfathered in
// test-language-allowlist.json; an entry must be removed when its file is
// migrated or deleted so the allowlist can only shrink.

import {execFileSync} from 'node:child_process'
import {readFileSync} from 'node:fs'
import {fileURLToPath} from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const allowlistPath = new URL('./test-language-allowlist.json', import.meta.url)
const allowlist = new Set(JSON.parse(readFileSync(allowlistPath, 'utf8')))
const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {cwd: root, encoding: 'utf8'}).split('\0').filter(Boolean)
const existing = new Set(files)
const rejected = []
for (const file of files) {
  const match = /\.test\.(js|mjs|cjs|jsx)$/.exec(file)
  if (!match) continue
  if (allowlist.has(file)) continue
  rejected.push(file)
}
const stale = [...allowlist].filter(file => !existing.has(file)).sort()

if (rejected.length) {
  console.error('New tests must be TypeScript (.test.ts, .test.tsx, or .test.mts):')
  for (const file of rejected.sort()) console.error(`  ${file}`)
}
if (stale.length) {
  console.error('Remove migrated or deleted tests from scripts/test-language-allowlist.json:')
  for (const file of stale) console.error(`  ${file}`)
}
if (rejected.length || stale.length) process.exit(1)
checkDomAssertions(files)
