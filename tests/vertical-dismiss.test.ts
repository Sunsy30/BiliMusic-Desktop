import {expect, test} from 'vitest'
import {dismissOffset} from '../src/shared/useVerticalDismiss'

test('vertical dismissal follows drag, then compresses only above the expansion limit', () => {
  expect(dismissOffset(84, 0)).toBe(84)
  expect(dismissOffset(-80, 80)).toBe(-80)
  expect(dismissOffset(-81, 80)).toBeLessThan(-80)
  expect(dismissOffset(-152, 80)).toBe(-98)
  expect(dismissOffset(-10000, 80)).toBeGreaterThan(-116)
})
