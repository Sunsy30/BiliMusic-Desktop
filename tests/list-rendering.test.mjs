import assert from 'node:assert/strict'
import {test} from 'node:test'
import {readFileSync} from 'node:fs'

test('organizer grip overrides the phone button rule that permits native panning', () => {
  const css = readFileSync(new URL('../src/styles/list-organizer.css', import.meta.url), 'utf8')
  // The scoped rule must outrank the phone's :root[data-layout="mobile"] button rule.
  assert.match(css, /\[data-order-list\] \[data-order-row\] button\.order-drag-handle\s*\{[^}]*touch-action:none/)
})
