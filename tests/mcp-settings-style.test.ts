import {readFileSync} from 'node:fs'
import {expect, test} from 'vitest'

const source = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8')

test('MCP settings keep narrow actions and switches at touch size', () => {
  const settings = source('features/settings/mcp-settings.css')
  expect(settings).toMatch(/@media \(max-width: 620px\) \{[^}]*\.mcp-settings \.ui-btn \{[^}]*min-width:\s*var\(--control-touch\)[^}]*min-height:\s*var\(--control-touch\)/)
  expect(source('styles/media-features.css')).toMatch(/\.mcp-toggle > \.auto-resume-switch/)
})
